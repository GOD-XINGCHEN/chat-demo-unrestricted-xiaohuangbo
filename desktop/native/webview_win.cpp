// Windows 原生窗口：Win32 窗口 + WebView2（系统自带的 Edge WebView2 运行时，不是浏览器）。
//
// WebView2 SDK 由 scripts/build-desktop.mjs 下载到 desktop/vendor/webview2（不入库）：
//   include/WebView2.h 等头文件，lib/x64/WebView2LoaderStatic.lib。
// 运行时需要机器上装有 Edge WebView2 Runtime（Windows 11 / 新版 Edge 自带）。
#include <windows.h>

// WebView2.h 是 MIDL 生成的代码，用 `interface` 作为 `struct` 的别名
// （`typedef interface ICoreWebView2X ICoreWebView2X;`）。
// 这个宏由 SDK 头提供，但**在哪个头里随 SDK 版本而异**（老版本在 rpcndr.h，
// 新版本挪到了 objbase.h），而 WebView2.h 只 include rpc.h / rpcndr.h。
// 用 clang 编 MSVC 目标时宏常常没被引入，表现为整片头文件解析失败：
//   error: unknown type name 'interface'
// 这里按 SDK 的同一含义兜底；已经定义过就保持不变（MSVC 下不会走到这里）。
#ifndef interface
#define interface struct
#endif

#include <WebView2.h>
#include <wrl.h>

#include <string>

#include "webview_abi.h"

using Microsoft::WRL::Callback;
using Microsoft::WRL::ComPtr;

static HWND g_hwnd = nullptr;
static ComPtr<ICoreWebView2Controller> g_controller;
static bool g_env_failed = false;

static std::wstring widen(const uint8_t *bytes, uint64_t len) {
    if (bytes == nullptr || len == 0u) {
        return std::wstring();
    }
    const int needed = MultiByteToWideChar(
        CP_UTF8, 0, reinterpret_cast<const char *>(bytes), static_cast<int>(len), nullptr, 0);
    if (needed <= 0) {
        return std::wstring();
    }
    std::wstring out(static_cast<size_t>(needed), L'\0');
    MultiByteToWideChar(CP_UTF8, 0, reinterpret_cast<const char *>(bytes), static_cast<int>(len),
                        out.data(), needed);
    return out;
}

static LRESULT CALLBACK wnd_proc(HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam) {
    switch (msg) {
    case WM_SIZE:
        if (g_controller) {
            RECT bounds;
            GetClientRect(hwnd, &bounds);
            g_controller->put_Bounds(bounds);
        }
        return 0;
    case WM_DESTROY:
        PostQuitMessage(0);
        return 0;
    default:
        return DefWindowProcW(hwnd, msg, wParam, lParam);
    }
}

int blood_desktop_webview_open(const uint8_t *url, uint64_t url_len,
                               const uint8_t *title, uint64_t title_len,
                               const uint8_t *data_dir, uint64_t data_dir_len,
                               uint32_t width, uint32_t height) {
    if (url == nullptr || url_len == 0u || url_len > 65536u) {
        return BLOOD_WEBVIEW_ERR_INVALID_ARG;
    }
    if (title_len > 4096u || data_dir_len > 4096u) {
        return BLOOD_WEBVIEW_ERR_INVALID_ARG;
    }
    if (width < 320u || width > 16384u || height < 240u || height > 16384u) {
        return BLOOD_WEBVIEW_ERR_INVALID_ARG;
    }

    if (FAILED(CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED))) {
        return BLOOD_WEBVIEW_ERR_FAILED;
    }

    HINSTANCE instance = GetModuleHandleW(nullptr);
    WNDCLASSEXW wc = {};
    wc.cbSize = sizeof(wc);
    wc.lpfnWndProc = wnd_proc;
    wc.hInstance = instance;
    wc.hCursor = LoadCursorW(nullptr, IDC_ARROW);
    wc.lpszClassName = L"BloodDesktopWebviewWindow";
    RegisterClassExW(&wc);

    std::wstring title_w = widen(title, title_len);
    if (title_w.empty()) {
        title_w = L"DeepSeek Unrestricted";
    }
    RECT rect = {0, 0, static_cast<LONG>(width), static_cast<LONG>(height)};
    AdjustWindowRect(&rect, WS_OVERLAPPEDWINDOW, FALSE);
    g_hwnd = CreateWindowExW(0, wc.lpszClassName, title_w.c_str(), WS_OVERLAPPEDWINDOW,
                             CW_USEDEFAULT, CW_USEDEFAULT,
                             rect.right - rect.left, rect.bottom - rect.top,
                             nullptr, nullptr, instance, nullptr);
    if (g_hwnd == nullptr) {
        CoUninitialize();
        return BLOOD_WEBVIEW_ERR_FAILED;
    }
    ShowWindow(g_hwnd, SW_SHOW);
    UpdateWindow(g_hwnd);

    const std::wstring data_dir_w = widen(data_dir, data_dir_len);
    const wchar_t *user_data = data_dir_w.empty() ? nullptr : data_dir_w.c_str();
    const std::wstring url_w = widen(url, url_len);
    g_env_failed = false;

    const HRESULT started = CreateCoreWebView2EnvironmentWithOptions(
        nullptr, user_data, nullptr,
        Callback<ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler>(
            [url_w](HRESULT result, ICoreWebView2Environment *env) -> HRESULT {
                if (FAILED(result) || env == nullptr) {
                    g_env_failed = true;
                    PostMessageW(g_hwnd, WM_CLOSE, 0, 0);
                    return result;
                }
                return env->CreateCoreWebView2Controller(
                    g_hwnd,
                    Callback<ICoreWebView2CreateCoreWebView2ControllerCompletedHandler>(
                        [url_w](HRESULT controller_result, ICoreWebView2Controller *controller) -> HRESULT {
                            if (FAILED(controller_result) || controller == nullptr) {
                                g_env_failed = true;
                                PostMessageW(g_hwnd, WM_CLOSE, 0, 0);
                                return controller_result;
                            }
                            g_controller = controller;
                            RECT bounds;
                            GetClientRect(g_hwnd, &bounds);
                            controller->put_Bounds(bounds);
                            controller->put_IsVisible(TRUE);
                            ComPtr<ICoreWebView2> webview;
                            controller->get_CoreWebView2(&webview);
                            if (webview) {
                                webview->Navigate(url_w.c_str());
                            }
                            return S_OK;
                        })
                        .Get());
            })
            .Get());
    if (FAILED(started)) {
        g_env_failed = true;
    }

    MSG msg;
    while (GetMessageW(&msg, nullptr, 0, 0) > 0) {
        TranslateMessage(&msg);
        DispatchMessageW(&msg);
    }

    const bool failed = g_env_failed;
    g_controller.Reset();
    g_hwnd = nullptr;
    CoUninitialize();
    return failed ? BLOOD_WEBVIEW_ERR_FAILED : BLOOD_WEBVIEW_OK;
}

int blood_desktop_webview_request_close(void) {
    if (g_hwnd != nullptr) {
        // PostMessage 线程安全：从别的线程请求关窗
        PostMessageW(g_hwnd, WM_CLOSE, 0, 0);
    }
    return BLOOD_WEBVIEW_OK;
}
