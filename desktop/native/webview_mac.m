/* macOS 原生窗口：NSWindow + WKWebView（系统 WebView，不是浏览器）。
 *
 * 必须在进程主线程调用（AppKit 硬性要求），`[NSApp run]` 一直阻塞到窗口关闭。
 * `data_dir` 在 macOS 上被忽略：WKWebView 的默认数据仓库本来就按应用隔离。
 */
#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>

#include "webview_abi.h"

#include <stdlib.h>
#include <string.h>

static NSWindow *g_window = nil;

@interface BloodWebviewWindowDelegate : NSObject <NSWindowDelegate>
@end

@implementation BloodWebviewWindowDelegate
- (void)windowWillClose:(NSNotification *)note {
    (void)note;
    [NSApp stop:nil];
}
@end

static BloodWebviewWindowDelegate *g_delegate = nil;

static NSString *to_nsstring(const uint8_t *bytes, uint64_t len) {
    if (bytes == NULL || len == 0u) {
        return @"";
    }
    NSData *data = [NSData dataWithBytes:bytes length:(NSUInteger)len];
    return [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding] ?: @"";
}

int blood_desktop_webview_open(const uint8_t *url, uint64_t url_len,
                               const uint8_t *title, uint64_t title_len,
                               const uint8_t *data_dir, uint64_t data_dir_len,
                               uint32_t width, uint32_t height) {
    (void)data_dir;
    (void)data_dir_len;

    if (url == NULL || url_len == 0u || url_len > 65536u) {
        return BLOOD_WEBVIEW_ERR_INVALID_ARG;
    }
    if (title_len > 4096u) {
        return BLOOD_WEBVIEW_ERR_INVALID_ARG;
    }
    if (width < 320u || width > 16384u || height < 240u || height > 16384u) {
        return BLOOD_WEBVIEW_ERR_INVALID_ARG;
    }

    @autoreleasepool {
        NSApplication *app = [NSApplication sharedApplication];
        [app setActivationPolicy:NSApplicationActivationPolicyRegular];

        NSRect frame = NSMakeRect(0.0, 0.0, (CGFloat)width, (CGFloat)height);
        NSWindowStyleMask style = NSWindowStyleMaskTitled | NSWindowStyleMaskClosable
            | NSWindowStyleMaskMiniaturizable | NSWindowStyleMaskResizable;
        g_window = [[NSWindow alloc] initWithContentRect:frame
                                              styleMask:style
                                                backing:NSBackingStoreBuffered
                                                  defer:NO];
        if (g_window == nil) {
            return BLOOD_WEBVIEW_ERR_FAILED;
        }
        [g_window setTitle:to_nsstring(title, title_len)];
        [g_window center];

        WKWebViewConfiguration *config = [[WKWebViewConfiguration alloc] init];
        WKWebView *view = [[WKWebView alloc] initWithFrame:frame configuration:config];
        if (view == nil) {
            g_window = nil;
            return BLOOD_WEBVIEW_ERR_FAILED;
        }
        [g_window setContentView:view];

        g_delegate = [[BloodWebviewWindowDelegate alloc] init];
        g_window.delegate = g_delegate;

        NSURL *target = [NSURL URLWithString:to_nsstring(url, url_len)];
        if (target == nil) {
            g_window = nil;
            return BLOOD_WEBVIEW_ERR_INVALID_ARG;
        }
        [view loadRequest:[NSURLRequest requestWithURL:target]];

        [g_window makeKeyAndOrderFront:nil];
        [app activateIgnoringOtherApps:YES];
        [app run];
        g_window = nil;
    }
    return BLOOD_WEBVIEW_OK;
}

int blood_desktop_webview_request_close(void) {
    dispatch_async(dispatch_get_main_queue(), ^{
        if (g_window != nil) {
            [g_window close];
        }
    });
    return BLOOD_WEBVIEW_OK;
}
