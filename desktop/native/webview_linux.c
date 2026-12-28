/* Linux 原生窗口：GTK3 窗口 + WebKitGTK 4.1 WebView（系统自带的 WebView，不是浏览器）。
 *
 * 只声明用到的十几个 C 符号、句柄一律 `void *`，**不包含任何发行版头文件**：
 * Blood 的 `Link` 不支持 pkg-config，而 WebKitGTK / GTK 的头文件路径各发行版不同
 * （`/usr/include/webkitgtk-4.1`、`/usr/lib/<triple>/glib-2.0/include` …），
 * 写死 include 路径换台机器就编不过。这些符号的签名多年未变，链
 * `-lwebkit2gtk-4.1 -lgtk-3 -lgobject-2.0 -lglib-2.0` 即可。
 */
#include "webview_abi.h"

#include <stddef.h>
#include <stdlib.h>
#include <string.h>

typedef void *gpointer;
typedef int gint;
typedef unsigned int guint;
typedef unsigned long gulong;

extern int gtk_init_check(int *argc, char ***argv);
extern void *gtk_window_new(int type);
extern void gtk_window_set_title(void *window, const char *title);
extern void gtk_window_set_default_size(void *window, gint width, gint height);
extern void gtk_container_add(void *container, void *widget);
extern void gtk_widget_show_all(void *widget);
extern void gtk_widget_destroy(void *widget);
extern void gtk_window_present(void *window);
extern void gtk_main(void);
extern void gtk_main_quit(void);
extern gulong g_signal_connect_data(gpointer instance, const char *detailed_signal,
                                    void (*c_handler)(void), gpointer data,
                                    void (*destroy_data)(gpointer, gpointer),
                                    int connect_flags);
extern guint g_idle_add(void (*function)(gpointer), gpointer data);
extern void *webkit_website_data_manager_new(const char *first_option_name, ...);
extern void *webkit_web_context_new_with_website_data_manager(void *manager);
extern void *webkit_web_view_new_with_context(void *context);
extern void *webkit_web_view_new(void);
extern void webkit_web_view_load_uri(void *web_view, const char *uri);

/* GtkWindowType.GTK_WINDOW_TOPLEVEL */
#define BLOOD_GTK_WINDOW_TOPLEVEL 0

static volatile int g_close_requested = 0;
static void *g_window = NULL;

static void on_window_destroy(void *widget, gpointer data) {
    (void)widget;
    (void)data;
    gtk_main_quit();
}

static void on_idle_close(gpointer data) {
    (void)data;
    if (g_close_requested && g_window != NULL) {
        /* 走和用户点关闭同一条路：销毁窗口 → destroy 信号 → on_window_destroy → gtk_main_quit。
         * 直接 gtk_main_quit 会绕过 destroy 信号，那条路就永远没人验证了。 */
        void *window = g_window;
        g_window = NULL;
        gtk_widget_destroy(window);
    }
}

static char *dup_bytes(const uint8_t *src, uint64_t len) {
    char *out = (char *)malloc((size_t)len + 1u);
    if (out == NULL) {
        return NULL;
    }
    if (len > 0u && src != NULL) {
        memcpy(out, src, (size_t)len);
    }
    out[len] = '\0';
    return out;
}

static void free_all(char *a, char *b, char *c) {
    free(a);
    free(b);
    free(c);
}

int blood_desktop_webview_open(const uint8_t *url, uint64_t url_len,
                               const uint8_t *title, uint64_t title_len,
                               const uint8_t *data_dir, uint64_t data_dir_len,
                               uint32_t width, uint32_t height) {
    if (url == NULL || url_len == 0u || url_len > 65536u) {
        return BLOOD_WEBVIEW_ERR_INVALID_ARG;
    }
    if (title_len > 4096u || data_dir_len > 4096u) {
        return BLOOD_WEBVIEW_ERR_INVALID_ARG;
    }
    if (width < 320u || width > 16384u || height < 240u || height > 16384u) {
        return BLOOD_WEBVIEW_ERR_INVALID_ARG;
    }

    char *url_s = dup_bytes(url, url_len);
    char *title_s = dup_bytes(title, title_len);
    char *dir_s = dup_bytes(data_dir, data_dir_len);
    if (url_s == NULL || title_s == NULL || dir_s == NULL) {
        free_all(url_s, title_s, dir_s);
        return BLOOD_WEBVIEW_ERR_FAILED;
    }

    g_close_requested = 0;
    if (!gtk_init_check(NULL, NULL)) {
        /* 没有可用的显示（无 X11 / Wayland 会话） */
        free_all(url_s, title_s, dir_s);
        return BLOOD_WEBVIEW_ERR_FAILED;
    }

    void *window = gtk_window_new(BLOOD_GTK_WINDOW_TOPLEVEL);
    if (window == NULL) {
        free_all(url_s, title_s, dir_s);
        return BLOOD_WEBVIEW_ERR_FAILED;
    }
    g_window = window;
    gtk_window_set_title(window, title_s);
    gtk_window_set_default_size(window, (gint)width, (gint)height);

    void *view = NULL;
    if (dir_s[0] != '\0') {
        /* 独立数据目录：localStorage / IndexedDB 落在 data_dir，与浏览器版隔离 */
        void *manager = webkit_website_data_manager_new("base-data-directory", dir_s,
                                                        "base-cache-directory", dir_s, NULL);
        if (manager != NULL) {
            void *context = webkit_web_context_new_with_website_data_manager(manager);
            if (context != NULL) {
                view = webkit_web_view_new_with_context(context);
            }
        }
    }
    if (view == NULL) {
        /* 数据目录不可用时退回默认上下文：功能不受影响，只是数据落在默认位置 */
        view = webkit_web_view_new();
    }
    if (view == NULL) {
        free_all(url_s, title_s, dir_s);
        return BLOOD_WEBVIEW_ERR_FAILED;
    }

    gtk_container_add(window, view);
    g_signal_connect_data(window, "destroy", (void (*)(void))on_window_destroy, NULL, NULL, 0);
    webkit_web_view_load_uri(view, url_s);
    gtk_widget_show_all(window);
    /* 把自己抬到前台：桌面端启动后应该立刻可见，而不是压在别的窗口下面 */
    gtk_window_present(window);
    gtk_main();

    g_window = NULL;
    free_all(url_s, title_s, dir_s);
    return BLOOD_WEBVIEW_OK;
}

int blood_desktop_webview_request_close(void) {
    g_close_requested = 1;
    /* g_idle_add 线程安全：把退出动作排到 GTK 主循环里执行 */
    g_idle_add(on_idle_close, NULL);
    return BLOOD_WEBVIEW_OK;
}
