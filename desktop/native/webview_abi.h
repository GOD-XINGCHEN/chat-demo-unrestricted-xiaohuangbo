/* 原生窗口 + 系统 WebView 的 C ABI（`desktop/native/webview_*.c|*.m` 实现）。
 *
 * 三个平台各有一份实现，符号与语义完全一致：
 *   Linux    GTK3 窗口 + WebKitGTK 4.1 WebView
 *   macOS    NSWindow + WKWebView
 *   Windows  Win32 窗口 + WebView2
 *
 * `blood_desktop_webview_open` 必须在进程主线程调用（macOS 的 Cocoa 硬性要求），
 * 它会一直阻塞到窗口被关闭；`blood_desktop_webview_request_close` 可以从其它线程调用。
 */
#ifndef BLOOD_DESKTOP_WEBVIEW_ABI_H
#define BLOOD_DESKTOP_WEBVIEW_ABI_H

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* 结果码。 */
#define BLOOD_WEBVIEW_OK               0
#define BLOOD_WEBVIEW_ERR_UNSUPPORTED  (-1)
#define BLOOD_WEBVIEW_ERR_INVALID_ARG  (-2)
#define BLOOD_WEBVIEW_ERR_FAILED       (-3)

/* 打开原生窗口并加载 `url`，阻塞到窗口关闭。
 *
 * url / title / data_dir 都是 UTF-8 字节（不必 NUL 结尾，长度单独给）：
 *   data_dir 为空串时用平台默认的 WebView 数据目录；
 *   非空时用它存 localStorage / IndexedDB 等站点数据（桌面端与浏览器版隔离）。
 */
int blood_desktop_webview_open(const uint8_t *url, uint64_t url_len,
                               const uint8_t *title, uint64_t title_len,
                               const uint8_t *data_dir, uint64_t data_dir_len,
                               uint32_t width, uint32_t height);

/* 请求关闭窗口；线程安全，窗口没开时是无害的空操作。 */
int blood_desktop_webview_request_close(void);

#ifdef __cplusplus
}
#endif

#endif /* BLOOD_DESKTOP_WEBVIEW_ABI_H */
