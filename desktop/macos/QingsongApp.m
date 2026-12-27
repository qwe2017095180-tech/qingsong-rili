#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>
#import <UserNotifications/UserNotifications.h>
#import <CFNetwork/CFNetwork.h>
#include <signal.h>

#pragma mark - JSON value helpers

// 服务端 JSON 里的可选字段可能是 NSNull，直接强转或调用字符串方法会抛
// NSInvalidArgumentException。所有跨进程字段统一走这里的类型守卫。
static NSString *QSStringValue(id value) {
    if ([value isKindOfClass:NSString.class]) return value;
    if ([value isKindOfClass:NSNumber.class]) return [value stringValue];
    return nil;
}

static NSDictionary *QSDictionaryValue(id value) {
    return [value isKindOfClass:NSDictionary.class] ? value : nil;
}

static NSNumber *QSNumberValue(id value) {
    if ([value isKindOfClass:NSNumber.class]) return value;
    if ([value isKindOfClass:NSString.class]) {
        NSNumberFormatter *formatter = [[NSNumberFormatter alloc] init];
        formatter.numberStyle = NSNumberFormatterDecimalStyle;
        return [formatter numberFromString:value];
    }
    return nil;
}

static BOOL QSBoolValue(id value, BOOL fallback) {
    return [value isKindOfClass:NSNumber.class] ? [value boolValue] : fallback;
}

static NSError *QSError(NSString *message) {
    return [NSError errorWithDomain:@"QingsongRili" code:-1 userInfo:@{NSLocalizedDescriptionKey: message}];
}

@interface QingsongAppDelegate : NSObject <NSApplicationDelegate, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate, UNUserNotificationCenterDelegate, NSMenuDelegate>
@property (nonatomic, strong) NSWindow *window;
@property (nonatomic, strong) WKWebView *webView;
@property (nonatomic, strong) NSTask *serverTask;
@property (nonatomic, strong) NSPipe *serverPipe;
@property (nonatomic, strong) NSFileHandle *serverLogHandle;
@property (nonatomic, strong) NSURL *serverURL;
@property (nonatomic, copy) NSString *projectDir;
@property (nonatomic, strong) NSStatusItem *statusItem;
@property (nonatomic, strong) NSMenu *trayMenu;
@property (nonatomic, strong) NSTimer *pollTimer;
@property (nonatomic, copy) NSDictionary *lastPrefs;
@property (nonatomic, copy) NSDictionary *desktopState;
@property (nonatomic, copy) NSDictionary *updateState;
@property (nonatomic, copy) NSDictionary *pendingNavigation;
@property (nonatomic, strong) NSMutableSet<NSString *> *inFlight;
@property (nonatomic, strong) NSMutableDictionary<NSString *, NSNumber *> *delivered;
@property (nonatomic, strong) NSMutableArray *authWaiters;
@property (nonatomic, copy) NSString *launchError;
@property (nonatomic) BOOL authRequestInFlight;
@property (nonatomic, copy) NSString *notifyError;
@property (nonatomic, copy) NSString *traySignature;
@property (nonatomic) double serverReadyAt;
@property (nonatomic) BOOL ownsServer, quitting, restarting, silent, closeToTray, autoLaunchApplied;
@property (nonatomic) BOOL prefsPending, queuePending, statePending, updatePending, pageReady, trayMenuOpen;
@end

@implementation QingsongAppDelegate

- (void)applicationDidFinishLaunching:(__unused NSNotification *)notification {
    self.projectDir = [self resolveProjectDir];
    self.closeToTray = YES;
    self.desktopState = @{};
    NSArray *args = NSProcessInfo.processInfo.arguments;
    self.silent = [args containsObject:@"--silent"] || [args containsObject:@"--hidden"] || [args containsObject:@"--autostart-silent"];
    self.inFlight = [NSMutableSet set];
    self.delivered = [NSMutableDictionary dictionary];
    self.authWaiters = [NSMutableArray array];
    [UNUserNotificationCenter currentNotificationCenter].delegate = self;

    [self setupMenu];
    [self setupStatusItem];
    [self probeWechatContainerAccess];

    NSNotificationCenter *workspaceCenter = NSWorkspace.sharedWorkspace.notificationCenter;
    [workspaceCenter addObserver:self selector:@selector(systemDidWake:) name:NSWorkspaceDidWakeNotification object:nil];
    // 对齐 Windows powerMonitor.on('unlock-screen', wake)：锁屏解锁后立即补跑错过的整理。
    [[NSDistributedNotificationCenter defaultCenter] addObserver:self selector:@selector(systemDidWake:)
                                                             name:@"com.apple.screenIsUnlocked"
                                                           object:nil
                                               suspensionBehavior:NSNotificationSuspensionBehaviorDeliverImmediately];

    if (self.silent) [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
    else [self showMainWindow];
    [self bootstrapServer];
}

- (void)probeWechatContainerAccess {
    // 由桌面 App 发起容器访问，让 macOS 在需要时显示系统授权弹窗。
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
        NSString *xwechatPath = [NSHomeDirectory() stringByAppendingPathComponent:
            @"Library/Containers/com.tencent.xinWeChat/Data/Documents/xwechat_files"];
        [[NSFileManager defaultManager] contentsOfDirectoryAtPath:xwechatPath error:NULL];
    });
}

- (BOOL)applicationShouldHandleReopen:(__unused NSApplication *)sender hasVisibleWindows:(__unused BOOL)flag {
    // 无论窗口被最小化、关闭到托盘还是隐藏，Dock 点击都应一键唤出。
    [self showMainWindow];
    return YES;
}

- (BOOL)applicationShouldTerminateAfterLastWindowClosed:(__unused NSApplication *)sender {
    return !self.closeToTray;
}

- (void)applicationWillTerminate:(__unused NSNotification *)notification {
    self.quitting = YES;
    [self.pollTimer invalidate];
    [NSWorkspace.sharedWorkspace.notificationCenter removeObserver:self];
    [[NSDistributedNotificationCenter defaultCenter] removeObserver:self];
    [self stopOwnedServer];
}

#pragma mark - Window & Menu

- (void)quitApp {
    self.quitting = YES;
    [NSApp terminate:nil];
}

- (void)showMainWindow {
    [NSApp setActivationPolicy:NSApplicationActivationPolicyRegular];
    if (!self.window) {
        [self setupWindow];
        if (self.serverURL) [self goHome];
        else [self showSplash:@"正在启动轻松日程…" isError:NO];
    }
    [self.window deminiaturize:nil];
    [self.window makeKeyAndOrderFront:nil];
    [NSApp activateIgnoringOtherApps:YES];
    [self navigateIfReady];
    [self hello];
}

- (BOOL)windowShouldClose:(NSWindow *)sender {
    if (!self.closeToTray) return YES;
    [sender orderOut:nil];
    [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
    [self hello];
    return NO;
}

- (void)windowDidBecomeKey:(__unused NSNotification *)note { [self hello]; }
- (void)windowDidResignKey:(__unused NSNotification *)note { [self hello]; }

- (void)api:(NSString *)route body:(NSDictionary *)body completion:(void (^)(NSDictionary *))completion {
    if (!self.serverURL) { if (completion) completion(nil); return; }
    NSURL *url = [NSURL URLWithString:route relativeToURL:self.serverURL];
    NSMutableURLRequest *req = [NSMutableURLRequest requestWithURL:url];
    req.timeoutInterval = 8;
    if (body) {
        req.HTTPMethod = @"POST";
        [req setValue:@"application/json" forHTTPHeaderField:@"Content-Type"];
        req.HTTPBody = [NSJSONSerialization dataWithJSONObject:body options:0 error:nil];
    }
    NSURLSessionDataTask *task = [NSURLSession.sharedSession dataTaskWithRequest:req completionHandler:^(NSData *data, NSURLResponse *resp, NSError *error) {
        if (!completion) return;
        id obj = !error && data && [(NSHTTPURLResponse *)resp statusCode] == 200
            ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;
        dispatch_async(dispatch_get_main_queue(), ^{ completion([obj isKindOfClass:NSDictionary.class] ? obj : nil); });
    }];
    [task resume];
}

- (void)hello {
    [self api:@"/api/desktop/hello" body:@{@"platform": @"darwin", @"isPackaged": @YES, @"autoLaunchSupported": @YES,
        @"traySupported": @(self.statusItem != nil), @"notificationSupported": @YES, @"launchedSilently": @(self.silent),
        @"autoLaunchApplied": @(self.autoLaunchApplied), @"autoLaunchError": self.launchError ?: NSNull.null,
        @"lastNotifyError": self.notifyError ?: NSNull.null, @"windowVisible": @(self.window.isVisible && !self.window.isMiniaturized),
        @"windowFocused": @(self.window.isKeyWindow && NSApp.isActive)} completion:nil];
}

- (void)organizeNow {
    [self api:@"/api/run" body:@{} completion:^(NSDictionary *result) {
        if (![result[@"ok"] boolValue]) {
            self.pendingNavigation = @{@"tab": @"settings", @"stab": @"ai"};
            [self showMainWindow];
        }
    }];
}

- (void)sendDigestNow {
    [self api:@"/api/bridge/digest-now" body:@{} completion:nil];
}

#pragma mark - LaunchAgent

- (void)syncPrefs:(NSDictionary *)prefs {
    if (![prefs isKindOfClass:NSDictionary.class]) return;
    BOOL enabled = QSBoolValue(prefs[@"autoLaunch"], NO);
    BOOL silent = QSBoolValue(prefs[@"silentLaunch"], NO);
    // closeToTray 缺失或为 NSNull 时按 Windows 默认值 YES 处理。
    self.closeToTray = QSBoolValue(prefs[@"closeToTray"], YES);

    BOOL firstLoad = self.lastPrefs == nil;
    BOOL changed = firstLoad
        ? (enabled || QSBoolValue(prefs[@"autoLaunchRevision"], NO))
        : (enabled != QSBoolValue(self.lastPrefs[@"autoLaunch"], NO)
            || (enabled && silent != QSBoolValue(self.lastPrefs[@"silentLaunch"], NO)));
    self.lastPrefs = prefs;
    [self updateTrayStatus];
    if (!changed) return;

    NSString *execPath = NSBundle.mainBundle.executablePath;
    if (!execPath.length) {
        self.launchError = @"无法获取应用可执行文件路径，开机自启未生效";
        self.autoLaunchApplied = NO;
        [self hello];
        return;
    }

    NSString *dir = [NSHomeDirectory() stringByAppendingPathComponent:@"Library/LaunchAgents"];
    NSString *label = @"com.qingsong.rili.desktop";
    NSString *file = [dir stringByAppendingPathComponent:[label stringByAppendingString:@".plist"]];
    NSError *error = nil;
    NSFileManager *fm = NSFileManager.defaultManager;
    if (enabled) {
        NSMutableArray *args = [NSMutableArray arrayWithObject:execPath];
        if (silent) [args addObject:@"--silent"];
        NSDictionary *plist = @{
            @"Label": label,
            @"ProgramArguments": args,
            @"RunAtLoad": @YES,
            // Aqua 限定在图形登录会话内，Interactive 避免被系统当作后台守护进程降权。
            @"LimitLoadToSessionType": @"Aqua",
            @"ProcessType": @"Interactive",
        };
        NSData *data = [NSPropertyListSerialization dataWithPropertyList:plist format:NSPropertyListXMLFormat_v1_0 options:0 error:&error];
        if (data && [fm createDirectoryAtPath:dir withIntermediateDirectories:YES attributes:nil error:&error]) {
            [data writeToFile:file options:NSDataWritingAtomic error:&error];
        }
    } else if ([fm fileExistsAtPath:file]) {
        [fm removeItemAtPath:file error:&error];
    }
    self.launchError = error ? error.localizedDescription : nil;
    self.autoLaunchApplied = !error && enabled;
    [self hello];
}

#pragma mark - Status item / tray menu

- (void)setupStatusItem {
    self.statusItem = [NSStatusBar.systemStatusBar statusItemWithLength:NSSquareStatusItemLength];
    NSImage *image = [NSImage imageWithSystemSymbolName:@"calendar" accessibilityDescription:@"轻松日程"];
    image.template = YES;
    self.statusItem.button.image = image;
    self.statusItem.button.toolTip = @"轻松日程";
    self.trayMenu = [[NSMenu alloc] initWithTitle:@"轻松日程"];
    self.trayMenu.delegate = self;
    self.trayMenu.autoenablesItems = NO;
    self.statusItem.menu = self.trayMenu;
    [self rebuildTrayMenuForce:YES];
}

- (NSString *)statusLine {
    NSDictionary *runState = QSDictionaryValue(self.desktopState[@"state"]);
    if (QSBoolValue(runState[@"running"], NO)) return @"正在整理中…";
    NSDictionary *scheduler = QSDictionaryValue(self.desktopState[@"scheduler"]);
    NSString *status = QSStringValue(scheduler[@"status"]);
    if ([status isEqualToString:@"no_groups"]) return @"等待选择通知群";
    if ([status isEqualToString:@"backend_not_ready"]) return @"等待配置 AI 渠道";
    if ([status isEqualToString:@"grace"]) return @"唤醒后即将补跑";
    NSDictionary *pendingRetry = QSDictionaryValue(scheduler[@"pendingRetry"]);
    NSNumber *nextAt = QSNumberValue(pendingRetry[@"nextRetryAt"]);
    BOOL isRetry = nextAt != nil;
    if (!nextAt) nextAt = QSNumberValue(scheduler[@"nextRunAt"]);
    if (!nextAt || nextAt.doubleValue <= 0) return @"未设置自动整理";
    // 服务端时间戳统一是毫秒。
    NSDate *date = [NSDate dateWithTimeIntervalSince1970:nextAt.doubleValue / 1000.0];
    NSDateFormatter *formatter = [[NSDateFormatter alloc] init];
    formatter.locale = [NSLocale localeWithLocaleIdentifier:@"zh_CN"];
    formatter.dateFormat = @"M月d日 HH:mm";
    return [NSString stringWithFormat:@"%@%@", isRetry ? @"下次重试 " : @"下次整理 ", [formatter stringFromDate:date]];
}

- (BOOL)isOrganizing {
    return QSBoolValue(QSDictionaryValue(self.desktopState[@"state"])[@"running"], NO);
}

- (NSString *)relayStatus {
    return QSStringValue(QSDictionaryValue(self.desktopState[@"bridge"])[@"relayStatus"]);
}

- (NSString *)traySignatureString {
    NSString *relay = [self relayStatus] ?: @"";
    BOOL digestEnabled = relay.length > 0 && ![relay isEqualToString:@"disabled"];
    NSString *updState = QSStringValue(self.updateState[@"state"]) ?: @"";
    NSString *updLatest = QSStringValue(self.updateState[@"latest"]) ?: @"";
    return [NSString stringWithFormat:@"%@|%d|%d|%@|%@|%@|%d|%d|%d",
        [self statusLine], [self isOrganizing] ? 1 : 0, digestEnabled ? 1 : 0, relay, updState, updLatest,
        QSBoolValue(self.lastPrefs[@"autoLaunch"], NO) ? 1 : 0,
        QSBoolValue(self.lastPrefs[@"silentLaunch"], NO) ? 1 : 0,
        QSBoolValue(self.lastPrefs[@"closeToTray"], YES) ? 1 : 0];
}

- (NSMenuItem *)addTrayItem:(NSMenu *)menu title:(NSString *)title action:(SEL)action enabled:(BOOL)enabled {
    NSMenuItem *item = [[NSMenuItem alloc] initWithTitle:title action:action keyEquivalent:@""];
    item.target = action ? self : nil;
    item.enabled = enabled;
    [menu addItem:item];
    return item;
}

- (NSMenuItem *)trayCheckbox:(NSString *)title key:(NSString *)key {
    NSMenuItem *item = [[NSMenuItem alloc] initWithTitle:title action:@selector(togglePref:) keyEquivalent:@""];
    item.target = self;
    item.representedObject = key;
    BOOL defaultValue = [key isEqualToString:@"closeToTray"];
    item.state = QSBoolValue(self.lastPrefs[key], defaultValue) ? NSControlStateValueOn : NSControlStateValueOff;
    return item;
}

- (void)rebuildTrayMenuForce:(BOOL)force {
    if (!self.statusItem) return;
    if (!force) return;
    self.traySignature = [self traySignatureString];

    NSMenu *menu = self.trayMenu;
    if (!menu) {
        menu = [[NSMenu alloc] initWithTitle:@"轻松日程"];
        menu.delegate = self;
        menu.autoenablesItems = NO;
        self.trayMenu = menu;
        self.statusItem.menu = menu;
    }
    // menuNeedsUpdate: 期间重建是 AppKit 支持的路径；轮询时只在菜单关闭时重建。
    [menu removeAllItems];

    [self addTrayItem:menu title:[self statusLine] action:nil enabled:NO];
    [self addTrayItem:menu title:@"打开轻松日程" action:@selector(showMainWindow) enabled:YES];
    NSString *updState = QSStringValue(self.updateState[@"state"]);
    NSString *updLatest = QSStringValue(self.updateState[@"latest"]);
    if ([updState isEqualToString:@"ready"] && updLatest.length > 0) {
        [self addTrayItem:menu
                    title:[NSString stringWithFormat:@"更新至 v%@（已下载）", updLatest]
                   action:@selector(applyPreparedUpdate)
                  enabled:!self.restarting];
    }
    BOOL running = [self isOrganizing];
    [self addTrayItem:menu title:running ? @"正在整理中…" : @"立即整理" action:@selector(organizeNow) enabled:!running];
    [menu addItem:[NSMenuItem separatorItem]];

    NSDictionary *relayLabels = @{@"connected": @"已加密连接", @"connecting": @"正在连接", @"error": @"连接异常"};
    NSString *relay = [self relayStatus];
    NSString *relayText = relay ? relayLabels[relay] : nil;
    if (!relayText) relayText = @"未开启";
    [self addTrayItem:menu title:[NSString stringWithFormat:@"手机通道 · %@", relayText] action:nil enabled:NO];
    BOOL digestEnabled = relay.length > 0 && ![relay isEqualToString:@"disabled"];
    [self addTrayItem:menu title:@"发送今日汇总到手机" action:@selector(sendDigestNow) enabled:digestEnabled];
    [menu addItem:[NSMenuItem separatorItem]];

    [menu addItem:[self trayCheckbox:@"开机自动启动" key:@"autoLaunch"]];
    [menu addItem:[self trayCheckbox:@"开机静默启动" key:@"silentLaunch"]];
    [menu addItem:[self trayCheckbox:@"关闭时最小化到托盘" key:@"closeToTray"]];
    [menu addItem:[NSMenuItem separatorItem]];

    [self addTrayItem:menu title:@"打开完全磁盘访问权限设置…" action:@selector(openFullDiskAccessSettings) enabled:YES];
    [self addTrayItem:menu title:@"退出轻松日程" action:@selector(quitApp) enabled:YES];
}

- (void)updateTrayStatus {
    if (!self.statusItem) return;
    NSString *line = [self statusLine];
    self.statusItem.button.toolTip = [NSString stringWithFormat:@"轻松日程 · %@", line];
    // 用户正展开菜单时绝不 removeAllItems，否则菜单会突然收起。
    if (self.trayMenuOpen) return;
    NSString *signature = [self traySignatureString];
    if (![signature isEqualToString:self.traySignature ?: @""]) [self rebuildTrayMenuForce:YES];
}

- (void)menuWillOpen:(NSMenu *)menu {
    if (menu == self.trayMenu) self.trayMenuOpen = YES;
}

- (void)menuDidClose:(NSMenu *)menu {
    if (menu == self.trayMenu) self.trayMenuOpen = NO;
}

- (void)menuNeedsUpdate:(NSMenu *)menu {
    if (menu == self.trayMenu) [self rebuildTrayMenuForce:YES];
}

- (void)togglePref:(NSMenuItem *)sender {
    NSString *key = QSStringValue(sender.representedObject);
    if (!key.length) return;
    BOOL current = QSBoolValue(self.lastPrefs[key], [key isEqualToString:@"closeToTray"]);
    BOOL next = !current;
    // AppKit 通常会自动切换 checkbox；这里显式同步一次，避免展开期间视觉状态回跳。
    sender.state = next ? NSControlStateValueOn : NSControlStateValueOff;
    [self api:@"/api/settings" body:@{key: @(next)} completion:^(NSDictionary *result) {
        NSDictionary *settings = QSDictionaryValue(result[@"settings"]);
        if (!settings) {
            // 更新失败时回滚勾选状态，避免 UI 与服务端设置长期不一致。
            sender.state = current ? NSControlStateValueOn : NSControlStateValueOff;
        } else {
            [self syncPrefs:settings];
        }
        [self updateTrayStatus];
    }];
}

#pragma mark - Notifications

- (void)ensureNotificationAuthorization:(void (^)(BOOL granted, NSString *errorText))completion {
    UNUserNotificationCenter *center = UNUserNotificationCenter.currentNotificationCenter;
    [center getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings *settings) {
        UNAuthorizationStatus status = settings.authorizationStatus;
        if (status == UNAuthorizationStatusAuthorized || status == UNAuthorizationStatusProvisional) {
            dispatch_async(dispatch_get_main_queue(), ^{ completion(YES, nil); });
            return;
        }
        if (status == UNAuthorizationStatusDenied) {
            dispatch_async(dispatch_get_main_queue(), ^{
                completion(NO, @"请在系统设置 → 通知 中允许轻松日程通知");
            });
            return;
        }
        // notDetermined：授权请求只在主线程串行发起，同一批通知不会重复弹系统授权框。
        dispatch_async(dispatch_get_main_queue(), ^{
            if (self.authRequestInFlight) {
                [self.authWaiters addObject:[completion copy]];
                return;
            }
            self.authRequestInFlight = YES;
            [center requestAuthorizationWithOptions:(UNAuthorizationOptionAlert | UNAuthorizationOptionSound | UNAuthorizationOptionBadge)
                                  completionHandler:^(BOOL granted, NSError *error) {
                NSString *errorText = granted ? nil : (error.localizedDescription ?: @"请在系统设置中允许轻松日程通知");
                dispatch_async(dispatch_get_main_queue(), ^{
                    self.authRequestInFlight = NO;
                    completion(granted, errorText);
                    NSArray *waiters = [self.authWaiters copy];
                    [self.authWaiters removeAllObjects];
                    for (id waiter in waiters) ((void (^)(BOOL, NSString *))waiter)(granted, errorText);
                });
            }];
        });
    }];
}

- (void)finishDelivery:(NSString *)identifier expiresAt:(NSNumber *)expiresAt error:(NSString *)errorText {
    [self.inFlight removeObject:identifier];
    double fallback = NSDate.date.timeIntervalSince1970 * 1000 + 5 * 60 * 1000;
    self.delivered[identifier] = @(expiresAt ? expiresAt.doubleValue : fallback);
    self.notifyError = errorText;
    [self ack:identifier];
    [self hello];
}

- (void)deliver:(NSDictionary *)item {
    if (![item isKindOfClass:NSDictionary.class]) return;
    NSString *identifier = QSStringValue(item[@"id"]);
    if (!identifier.length || [self.inFlight containsObject:identifier]) return;

    double now = NSDate.date.timeIntervalSince1970 * 1000;
    NSNumber *expiresAt = QSNumberValue(item[@"expiresAt"]);
    if (expiresAt && expiresAt.doubleValue <= now) { [self ack:identifier]; return; }
    if (self.delivered[identifier]) { [self ack:identifier]; return; }

    NSString *title = QSStringValue(item[@"title"]) ?: @"轻松日程";
    NSString *body = QSStringValue(item[@"body"]) ?: @"";
    NSDictionary *payload = QSDictionaryValue(item[@"payload"]);
    [self.inFlight addObject:identifier];

    __weak typeof(self) weakSelf = self;
    [self ensureNotificationAuthorization:^(BOOL granted, NSString *errorText) {
        QingsongAppDelegate *strongSelf = weakSelf;
        if (!strongSelf) return;
        if (!granted) {
            dispatch_async(dispatch_get_main_queue(), ^{
                QingsongAppDelegate *inner = weakSelf;
                if (inner) [inner finishDelivery:identifier expiresAt:expiresAt error:errorText];
            });
            return;
        }
        UNMutableNotificationContent *content = [[UNMutableNotificationContent alloc] init];
        content.title = title;
        content.body = body;
        content.sound = [UNNotificationSound defaultSound];
        if (payload) content.userInfo = payload;
        UNNotificationRequest *request = [UNNotificationRequest requestWithIdentifier:identifier content:content trigger:nil];
        [UNUserNotificationCenter.currentNotificationCenter addNotificationRequest:request withCompletionHandler:^(NSError *error) {
            dispatch_async(dispatch_get_main_queue(), ^{
                QingsongAppDelegate *inner = weakSelf;
                if (inner) [inner finishDelivery:identifier expiresAt:expiresAt error:error ? error.localizedDescription : nil];
            });
        }];
    }];
}

- (void)ack:(NSString *)identifier {
    [self api:@"/api/notifications/ack" body:@{@"id":identifier} completion:nil];
}

- (void)applyPreparedUpdate {
    if (self.restarting) return;
    NSString *tag = QSStringValue(self.updateState[@"tag"]) ?: @"";
    [self api:@"/api/update/apply" body:@{@"tag": tag, @"restart": @YES} completion:^(NSDictionary *result) {
        if (QSBoolValue(result[@"restarting"], NO)) {
            [self relaunchForUpdate];
        } else {
            self.pendingNavigation = @{@"tab": @"settings", @"stab": @"system"};
            [self showMainWindow];
        }
    }];
}

- (void)relaunchForUpdate {
    if (self.restarting) return;
    self.restarting = YES;
    self.quitting = YES;
    [self.pollTimer invalidate];
    self.pollTimer = nil;

    NSTask *task = self.ownsServer ? self.serverTask : nil;
    if (task) task.terminationHandler = nil;
    NSString *bundlePath = NSBundle.mainBundle.bundlePath;

    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        if (task && task.isRunning) {
            pid_t pid = task.processIdentifier;
            [task terminate];
            for (int i = 0; i < 25 && task.isRunning; i++) {
                [NSThread sleepForTimeInterval:0.1];
            }
            if (task.isRunning && pid > 0) kill(pid, SIGKILL);
        }
        dispatch_async(dispatch_get_main_queue(), ^{
            [self resetServerResources];
            if (bundlePath.length > 0 && [bundlePath hasSuffix:@".app"]) {
                NSTask *reopen = [[NSTask alloc] init];
                reopen.executableURL = [NSURL fileURLWithPath:@"/bin/sh"];
                reopen.arguments = @[@"-c", @"sleep 0.6; /usr/bin/open -n \"$1\"", @"_", bundlePath];
                [reopen launchAndReturnError:nil];
            }
            [NSApp terminate:nil];
        });
    });
}

#pragma mark - Polling

- (void)pollDesktop {
    if (self.restarting || self.quitting) return;
    [self hello];
    if (!self.prefsPending) {
        self.prefsPending = YES;
        [self api:@"/api/desktop/prefs" body:nil completion:^(NSDictionary *prefs) {
            self.prefsPending = NO;
            if (prefs) [self syncPrefs:prefs];
        }];
    }
    if (!self.statePending) {
        self.statePending = YES;
        [self api:@"/api/state" body:nil completion:^(NSDictionary *result) {
            self.statePending = NO;
            if (!result) return;
            self.desktopState = result;
            NSDictionary *settings = QSDictionaryValue(result[@"settings"]);
            if (settings) [self syncPrefs:settings];
            [self updateTrayStatus];
        }];
    }
    if (!self.updatePending) {
        self.updatePending = YES;
        [self api:@"/api/update/status" body:nil completion:^(NSDictionary *result) {
            self.updatePending = NO;
            if (!result) return;
            self.updateState = result;
            [self updateTrayStatus];
            NSNumber *restartAt = QSNumberValue(result[@"restartRequestedAt"]);
            if (restartAt.doubleValue > 0 && restartAt.doubleValue >= self.serverReadyAt - 5000.0) {
                [self relaunchForUpdate];
            }
        }];
    }
    if (self.queuePending) return;
    self.queuePending = YES;
    [self api:@"/api/notifications/pending" body:nil completion:^(NSDictionary *result) {
        self.queuePending = NO;
        double now = NSDate.date.timeIntervalSince1970 * 1000;
        for (NSString *key in self.delivered.allKeys)
            if (self.delivered[key].doubleValue <= now) [self.delivered removeObjectForKey:key];
        id notifications = result[@"notifications"];
        if (![notifications isKindOfClass:NSArray.class]) return;
        for (id item in notifications) {
            if ([item isKindOfClass:NSDictionary.class]) [self deliver:item];
        }
    }];
}

- (void)serverReady {
    [self.pollTimer invalidate];
    self.pageReady = NO;
    self.serverReadyAt = NSDate.date.timeIntervalSince1970 * 1000.0;
    if (self.webView) [self goHome];
    [self pollDesktop];
    __weak typeof(self) weakSelf = self;
    self.pollTimer = [NSTimer scheduledTimerWithTimeInterval:5 repeats:YES block:^(__unused NSTimer *timer) {
        [weakSelf pollDesktop];
    }];
}

- (void)systemDidWake:(__unused NSNotification *)note {
    dispatch_async(dispatch_get_main_queue(), ^{
        if (!self.serverURL || self.quitting) return;
        [self api:@"/api/scheduler/wake" body:@{} completion:^(__unused NSDictionary *result) {
            [self pollDesktop];
        }];
    });
}

#pragma mark - Navigation

- (void)navigateIfReady {
    if (!self.pendingNavigation || !self.pageReady || !self.webView.URL) return;
    if (![self isInternalURL:self.webView.URL]) return;
    if (self.webView.isLoading) return;
    // bridge.html 是手机端页面，先回首页，保留 pendingNavigation，首页加载完成后再执行跳转。
    if ([self.webView.URL.path isEqualToString:@"/bridge.html"]) {
        if (self.serverURL) [self.webView loadRequest:[NSURLRequest requestWithURL:self.serverURL]];
        return;
    }
    NSDictionary *payload = self.pendingNavigation;
    __weak typeof(self) weakSelf = self;
    [self.webView callAsyncJavaScript:@"if (typeof window.__qingsongNavigate === 'function') { return await window.__qingsongNavigate(payload); } return false;"
                            arguments:@{@"payload": payload}
                              inFrame:nil
                       inContentWorld:WKContentWorld.pageWorld
                    completionHandler:^(__unused id result, NSError *error) {
        if (error) return;
        dispatch_async(dispatch_get_main_queue(), ^{
            QingsongAppDelegate *strongSelf = weakSelf;
            // 只清除本次执行的 payload，避免异步期间新到的通知跳转被误清。
            if (strongSelf && strongSelf.pendingNavigation == payload) strongSelf.pendingNavigation = nil;
        });
    }];
}

- (void)webView:(WKWebView *)webView didFinishNavigation:(__unused WKNavigation *)navigation {
    self.pageReady = [self isInternalURL:webView.URL];
    [self navigateIfReady];
}

- (void)userNotificationCenter:(__unused UNUserNotificationCenter *)center
       willPresentNotification:(__unused UNNotification *)note
         withCompletionHandler:(void (^)(UNNotificationPresentationOptions))completion {
    completion(UNNotificationPresentationOptionBanner | UNNotificationPresentationOptionList | UNNotificationPresentationOptionSound);
}

- (void)userNotificationCenter:(__unused UNUserNotificationCenter *)center
didReceiveNotificationResponse:(UNNotificationResponse *)response
         withCompletionHandler:(void (^)(void))completion {
    dispatch_async(dispatch_get_main_queue(), ^{
        NSDictionary *payload = QSDictionaryValue(response.notification.request.content.userInfo);
        self.pendingNavigation = payload.count ? payload : nil;
        [self showMainWindow];
        completion();
    });
}

#pragma mark - Window setup

- (void)setupWindow {
    NSRect frame = NSMakeRect(0, 0, 1260, 860);
    NSWindowStyleMask style = NSWindowStyleMaskTitled | NSWindowStyleMaskClosable |
                              NSWindowStyleMaskMiniaturizable | NSWindowStyleMaskResizable;
    self.window = [[NSWindow alloc] initWithContentRect:frame
                                              styleMask:style
                                                backing:NSBackingStoreBuffered
                                                  defer:NO];
    self.window.title = @"轻松日程";
    self.window.releasedWhenClosed = NO;
    self.window.minSize = NSMakeSize(860, 600);
    // Apple Liquid Glass 底色 #f5f5f7。
    self.window.backgroundColor = [NSColor colorWithSRGBRed:245.0 / 255.0 green:245.0 / 255.0 blue:247.0 / 255.0 alpha:1.0];
    self.window.delegate = self;
    [self.window center];
    [self.window setFrameAutosaveName:@"QingsongRiliMainWindow"];

    WKWebViewConfiguration *config = [[WKWebViewConfiguration alloc] init];
    [config.preferences setValue:@YES forKey:@"developerExtrasEnabled"];

    self.webView = [[WKWebView alloc] initWithFrame:self.window.contentView.bounds configuration:config];
    self.webView.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    self.webView.navigationDelegate = self;
    self.webView.UIDelegate = self;
    [self.webView setValue:@NO forKey:@"drawsBackground"];

    [self.window.contentView addSubview:self.webView];
    [self.window makeKeyAndOrderFront:nil];
    [NSApp activateIgnoringOtherApps:YES];
}

- (void)setupMenu {
    NSMenu *mainMenu = [[NSMenu alloc] init];

    // App menu
    NSMenuItem *appItem = [[NSMenuItem alloc] init];
    [mainMenu addItem:appItem];
    NSMenu *appMenu = [[NSMenu alloc] initWithTitle:@"轻松日程"];
    [appMenu addItemWithTitle:@"关于轻松日程" action:@selector(orderFrontStandardAboutPanel:) keyEquivalent:@""];
    [appMenu addItem:[NSMenuItem separatorItem]];
    NSMenuItem *openData = [appMenu addItemWithTitle:@"打开数据目录" action:@selector(openDataFolder) keyEquivalent:@""];
    openData.target = self;
    NSMenuItem *openBrowser = [appMenu addItemWithTitle:@"在浏览器中打开" action:@selector(openInBrowser) keyEquivalent:@""];
    openBrowser.target = self;
    NSMenuItem *fullDiskAccessItem = [appMenu addItemWithTitle:@"打开完全磁盘访问权限设置…"
                                                      action:@selector(openFullDiskAccessSettings)
                                               keyEquivalent:@""];
    fullDiskAccessItem.target = self;
    [appMenu addItem:[NSMenuItem separatorItem]];
    [appMenu addItemWithTitle:@"隐藏轻松日程" action:@selector(hide:) keyEquivalent:@"h"];
    [appMenu addItemWithTitle:@"退出轻松日程" action:@selector(terminate:) keyEquivalent:@"q"];
    appItem.submenu = appMenu;

    // Edit menu (enables Cmd+C/V/X/A/Z in WKWebView inputs)
    NSMenuItem *editItem = [[NSMenuItem alloc] init];
    [mainMenu addItem:editItem];
    NSMenu *editMenu = [[NSMenu alloc] initWithTitle:@"编辑"];
    [editMenu addItemWithTitle:@"撤销" action:NSSelectorFromString(@"undo:") keyEquivalent:@"z"];
    [editMenu addItemWithTitle:@"重做" action:NSSelectorFromString(@"redo:") keyEquivalent:@"Z"];
    [editMenu addItem:[NSMenuItem separatorItem]];
    [editMenu addItemWithTitle:@"剪切" action:@selector(cut:) keyEquivalent:@"x"];
    [editMenu addItemWithTitle:@"复制" action:@selector(copy:) keyEquivalent:@"c"];
    [editMenu addItemWithTitle:@"粘贴" action:@selector(paste:) keyEquivalent:@"v"];
    [editMenu addItemWithTitle:@"全选" action:@selector(selectAll:) keyEquivalent:@"a"];
    editItem.submenu = editMenu;

    // View menu：本类自定义 action 必须显式指定 target，不能依赖响应者链。
    NSMenuItem *viewItem = [[NSMenuItem alloc] init];
    [mainMenu addItem:viewItem];
    NSMenu *viewMenu = [[NSMenu alloc] initWithTitle:@"视图"];
    NSMenuItem *reload = [viewMenu addItemWithTitle:@"重新加载" action:@selector(reloadPage) keyEquivalent:@"r"];
    reload.target = self;
    NSMenuItem *home = [viewMenu addItemWithTitle:@"回到首页" action:@selector(goHome) keyEquivalent:@"H"];
    home.target = self;
    [viewMenu addItem:[NSMenuItem separatorItem]];
    NSMenuItem *back = [viewMenu addItemWithTitle:@"后退" action:@selector(goBack) keyEquivalent:@"["];
    back.target = self;
    NSMenuItem *forward = [viewMenu addItemWithTitle:@"前进" action:@selector(goForward) keyEquivalent:@"]"];
    forward.target = self;
    viewItem.submenu = viewMenu;

    // Window menu
    NSMenuItem *winItem = [[NSMenuItem alloc] init];
    [mainMenu addItem:winItem];
    NSMenu *winMenu = [[NSMenu alloc] initWithTitle:@"窗口"];
    [winMenu addItemWithTitle:@"最小化" action:@selector(performMiniaturize:) keyEquivalent:@"m"];
    [winMenu addItemWithTitle:@"缩放" action:@selector(performZoom:) keyEquivalent:@""];
    winItem.submenu = winMenu;

    [NSApp setMainMenu:mainMenu];
}

- (void)reloadPage { [self.webView reload]; }
- (void)goBack { if (self.webView.canGoBack) [self.webView goBack]; }
- (void)goForward { if (self.webView.canGoForward) [self.webView goForward]; }
- (void)goHome {
    if (self.serverURL) {
        [self.webView loadRequest:[NSURLRequest requestWithURL:self.serverURL]];
    }
}
- (void)openDataFolder {
    NSString *dataDir = [self.projectDir stringByAppendingPathComponent:@"data"];
    [[NSWorkspace sharedWorkspace] openURL:[NSURL fileURLWithPath:dataDir]];
}
- (void)openInBrowser {
    if (self.serverURL) {
        [[NSWorkspace sharedWorkspace] openURL:self.serverURL];
    }
}
- (void)openFullDiskAccessSettings {
    NSURL *url = [NSURL URLWithString:@"x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles"];
    [[NSWorkspace sharedWorkspace] openURL:url];
}

#pragma mark - Server Discovery & Startup

- (NSString *)resolveProjectDir {
    NSFileManager *fm = [NSFileManager defaultManager];
    NSDictionary *env = [[NSProcessInfo processInfo] environment];
    NSString *envDir = env[@"QINGSONG_DIR"];
    if (envDir.length && [fm fileExistsAtPath:[envDir stringByAppendingPathComponent:@"server.mjs"]]) {
        return envDir;
    }
    NSString *plistDir = [[NSBundle mainBundle] objectForInfoDictionaryKey:@"QingsongProjectDir"];
    if ([plistDir isKindOfClass:[NSString class]] && plistDir.length &&
        [fm fileExistsAtPath:[plistDir stringByAppendingPathComponent:@"server.mjs"]]) {
        return plistDir;
    }
    NSString *bundleParent = [[[NSBundle mainBundle] bundlePath] stringByDeletingLastPathComponent];
    NSArray<NSString *> *candidates = @[
        bundleParent,
        [bundleParent stringByDeletingLastPathComponent]
    ];
    for (NSString *dir in candidates) {
        if ([fm fileExistsAtPath:[dir stringByAppendingPathComponent:@"server.mjs"]]) {
            return dir;
        }
    }
    return bundleParent;
}

- (NSString *)findNodeBinary {
    NSFileManager *fm = [NSFileManager defaultManager];
    NSString *home = NSHomeDirectory();
    NSArray<NSString *> *candidates = @[
        [home stringByAppendingPathComponent:@".local/bin/node"],
        @"/opt/homebrew/bin/node",
        @"/usr/local/bin/node",
        [home stringByAppendingPathComponent:@".dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin/node"],
        @"/usr/bin/node"
    ];
    for (NSString *p in candidates) {
        if ([fm isExecutableFileAtPath:p]) return p;
    }
    return nil;
}

- (NSURL *)findRunningServer {
    NSURLSessionConfiguration *cfg = [NSURLSessionConfiguration ephemeralSessionConfiguration];
    cfg.timeoutIntervalForRequest = 0.8;
    NSURLSession *session = [NSURLSession sessionWithConfiguration:cfg];

    int configuredPort = [NSProcessInfo.processInfo.environment[@"PORT"] intValue];
    for (int offset = 0; offset < (configuredPort > 0 ? 1 : 20); offset++) {
        int port = (configuredPort > 0 ? configuredPort : 7788) + offset;
        NSString *urlStr = [NSString stringWithFormat:@"http://127.0.0.1:%d/api/desktop/prefs", port];
        NSURL *stateURL = [NSURL URLWithString:urlStr];
        dispatch_semaphore_t sem = dispatch_semaphore_create(0);
        __block BOOL matched = NO;

        NSURLSessionDataTask *task = [session dataTaskWithURL:stateURL completionHandler:^(NSData *data, NSURLResponse *resp, NSError *err) {
            NSHTTPURLResponse *http = (NSHTTPURLResponse *)resp;
            if (!err && http.statusCode == 200 && data) {
                id obj = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
                if ([obj isKindOfClass:[NSDictionary class]] && obj[@"autoLaunch"] && obj[@"closeToTray"]) {
                    matched = YES;
                }
            }
            dispatch_semaphore_signal(sem);
        }];
        [task resume];
        dispatch_semaphore_wait(sem, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(1.0 * NSEC_PER_SEC)));
        if (matched) {
            return [NSURL URLWithString:[NSString stringWithFormat:@"http://127.0.0.1:%d", port]];
        }
    }
    return nil;
}

- (void)applySystemProxyToEnv:(NSMutableDictionary *)env {
    NSDictionary *settings = CFBridgingRelease(CFNetworkCopySystemProxySettings());
    if (![settings isKindOfClass:NSDictionary.class]) return;
    NSString *existingHttp = env[@"HTTP_PROXY"] ?: env[@"http_proxy"];
    NSString *existingHttps = env[@"HTTPS_PROXY"] ?: env[@"https_proxy"];
    if (!existingHttp.length && QSBoolValue(settings[(id)kCFNetworkProxiesHTTPEnable], NO)) {
        NSString *host = QSStringValue(settings[(id)kCFNetworkProxiesHTTPProxy]);
        NSNumber *port = QSNumberValue(settings[(id)kCFNetworkProxiesHTTPPort]);
        if (host.length && port.intValue > 0) {
            env[@"HTTP_PROXY"] = [NSString stringWithFormat:@"http://%@:%d", host, port.intValue];
        }
    }
    if (!existingHttps.length && QSBoolValue(settings[(id)kCFNetworkProxiesHTTPSEnable], NO)) {
        NSString *host = QSStringValue(settings[(id)kCFNetworkProxiesHTTPSProxy]);
        NSNumber *port = QSNumberValue(settings[(id)kCFNetworkProxiesHTTPSPort]);
        if (host.length && port.intValue > 0) {
            env[@"HTTPS_PROXY"] = [NSString stringWithFormat:@"http://%@:%d", host, port.intValue];
        }
    }
    if (env[@"HTTP_PROXY"] || env[@"HTTPS_PROXY"] || env[@"http_proxy"] || env[@"https_proxy"]) {
        NSString *noProxy = env[@"NO_PROXY"] ?: env[@"no_proxy"] ?: @"";
        if (![noProxy containsString:@"127.0.0.1"]) {
            NSString *localBypass = @"localhost,127.0.0.1,::1,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,*.local";
            env[@"NO_PROXY"] = noProxy.length ? [NSString stringWithFormat:@"%@,%@", noProxy, localBypass] : localBypass;
        }
    }
}

- (NSFileHandle *)openServerLog {
    NSString *dir = [NSHomeDirectory() stringByAppendingPathComponent:@"Library/Logs/QingsongRili"];
    NSFileManager *fm = NSFileManager.defaultManager;
    NSError *error = nil;
    if (![fm createDirectoryAtPath:dir withIntermediateDirectories:YES attributes:nil error:&error]) return nil;
    NSString *file = [dir stringByAppendingPathComponent:@"server.log"];
    NSDictionary *attrs = [fm attributesOfItemAtPath:file error:nil];
    if ([attrs[NSFileSize] unsignedLongLongValue] > 5 * 1024 * 1024) {
        [fm removeItemAtPath:file error:nil];
    }
    if (![fm fileExistsAtPath:file]) {
        [fm createFileAtPath:file contents:nil attributes:nil];
    }
    NSFileHandle *handle = [NSFileHandle fileHandleForWritingAtPath:file];
    [handle seekToEndOfFile];
    return handle;
}

- (void)appendServerLog:(NSString *)text {
    if (!text.length) return;
    NSData *data = [text dataUsingEncoding:NSUTF8StringEncoding];
    @synchronized (self) {
        if (self.serverLogHandle) [self.serverLogHandle writeData:data error:nil];
    }
}

- (void)resetServerResources {
    self.serverPipe.fileHandleForReading.readabilityHandler = nil;
    @synchronized (self) {
        [self.serverLogHandle closeFile];
        self.serverLogHandle = nil;
    }
    self.serverPipe = nil;
    self.serverTask = nil;
    self.ownsServer = NO;
}

- (NSURL *)launchLocalServerError:(NSError **)outError {
    NSString *entry = [self.projectDir stringByAppendingPathComponent:@"server.mjs"];
    if (![[NSFileManager defaultManager] fileExistsAtPath:entry]) {
        if (outError) {
            *outError = [NSError errorWithDomain:@"QingsongRili" code:1 userInfo:@{
                NSLocalizedDescriptionKey: [NSString stringWithFormat:@"未找到 server.mjs（目录：%@）", self.projectDir]
            }];
        }
        return nil;
    }
    NSString *nodePath = [self findNodeBinary];
    if (!nodePath) {
        if (outError) {
            *outError = [NSError errorWithDomain:@"QingsongRili" code:2 userInfo:@{
                NSLocalizedDescriptionKey: @"未找到 Node.js，请先安装 Node.js 18+"
            }];
        }
        return nil;
    }

    NSTask *task = [[NSTask alloc] init];
    task.executableURL = [NSURL fileURLWithPath:nodePath];
    task.arguments = @[entry];
    task.currentDirectoryURL = [NSURL fileURLWithPath:self.projectDir];

    NSMutableDictionary *env = [NSMutableDictionary dictionaryWithDictionary:[[NSProcessInfo processInfo] environment]];
    NSString *home = NSHomeDirectory();
    NSArray<NSString *> *extra = @[
        [home stringByAppendingPathComponent:@".local/bin"],
        @"/opt/homebrew/bin",
        @"/usr/local/bin",
        @"/usr/bin",
        @"/bin",
        @"/usr/sbin",
        @"/sbin"
    ];
    NSString *oldPath = env[@"PATH"] ?: @"";
    env[@"PATH"] = oldPath.length
        ? [NSString stringWithFormat:@"%@:%@", [extra componentsJoinedByString:@":"], oldPath]
        : [extra componentsJoinedByString:@":"];
    env[@"NO_OPEN"] = @"1";
    // Node.js 24 内置 fetch 默认忽略 HTTP_PROXY/HTTPS_PROXY；显式启用以遵守本机代理（避免校园网共用出口撞 ntfy.sh 429）。
    env[@"NODE_USE_ENV_PROXY"] = @"1";
    [self applySystemProxyToEnv:env];
    task.environment = env;

    NSPipe *pipe = [NSPipe pipe];
    self.serverPipe = pipe;
    self.serverLogHandle = [self openServerLog];
    task.standardOutput = pipe;
    task.standardError = pipe;

    __block NSURL *detected = nil;
    __block BOOL settled = NO;
    dispatch_semaphore_t sem = dispatch_semaphore_create(0);
    NSMutableString *acc = [NSMutableString string];
    NSRegularExpression *regex = [NSRegularExpression regularExpressionWithPattern:@"http://127\\.0\\.0\\.1:(\\d{2,5})" options:0 error:nil];

    __weak typeof(self) weakSelf = self;
    task.terminationHandler = ^(NSTask *finished) {
        dispatch_async(dispatch_get_main_queue(), ^{
            QingsongAppDelegate *strongSelf = weakSelf;
            if (!strongSelf || strongSelf.quitting) return;
            if (strongSelf.serverTask != finished || !strongSelf.serverURL) return;
            [strongSelf handleUnexpectedServerExit];
        });
    };

    // 先登记 serverTask，避免极短命进程在赋值前退出导致漏掉提示。
    self.serverTask = task;
    if (![task launchAndReturnError:outError]) {
        self.serverTask = nil;
        self.serverPipe = nil;
        @synchronized (self) {
            [self.serverLogHandle closeFile];
            self.serverLogHandle = nil;
        }
        return nil;
    }
    self.ownsServer = YES;

    // 关键修复：匹配到启动 URL 之后继续读取并排空 stdout/stderr。
    // 若在这里把 readabilityHandler 置 nil，常驻托盘运行久了管道写满 64KB，
    // node server.mjs 会永久阻塞在 write 上，表现为后台假死。
    pipe.fileHandleForReading.readabilityHandler = ^(NSFileHandle *handle) {
        NSData *data = [handle availableData];
        if (data.length == 0) {
            handle.readabilityHandler = nil;
            @synchronized (acc) {
                if (!settled) {
                    settled = YES;
                    dispatch_semaphore_signal(sem);
                }
            }
            return;
        }
        NSString *chunk = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
        if (!chunk.length) return;
        [weakSelf appendServerLog:chunk];
        @synchronized (acc) {
            if (settled || detected) return;
            [acc appendString:chunk];
            if (acc.length > 65536) [acc deleteCharactersInRange:NSMakeRange(0, acc.length - 65536)];
            NSTextCheckingResult *match = [regex firstMatchInString:acc options:0 range:NSMakeRange(0, acc.length)];
            if (!match) return;
            detected = [NSURL URLWithString:[acc substringWithRange:match.range]];
            settled = YES;
            dispatch_semaphore_signal(sem);
        }
    };

    dispatch_semaphore_wait(sem, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(15.0 * NSEC_PER_SEC)));

    if (detected) return detected;
    NSURL *polled = [self findRunningServer];
    if (polled) return polled;

    [self stopOwnedServer];
    if (outError) {
        *outError = QSError(@"本地服务启动超时，请检查端口或 Node.js 环境");
    }
    return nil;
}

- (void)handleUnexpectedServerExit {
    if (self.quitting || self.restarting) return;
    [self.pollTimer invalidate];
    self.pollTimer = nil;
    self.prefsPending = NO;
    self.queuePending = NO;
    self.statePending = NO;
    self.serverURL = nil;
    self.pageReady = NO;
    [self resetServerResources];

    [NSApp setActivationPolicy:NSApplicationActivationPolicyRegular];
    [NSApp activateIgnoringOtherApps:YES];
    NSAlert *alert = [[NSAlert alloc] init];
    alert.messageText = @"轻松日程";
    alert.informativeText = @"后台服务已停止，是否重新启动？";
    [alert addButtonWithTitle:@"重新启动"];
    [alert addButtonWithTitle:@"退出"];
    if ([alert runModal] == NSAlertFirstButtonReturn) {
        [self showMainWindow];
        [self showSplash:@"正在重新启动轻松日程…" isError:NO];
        [self bootstrapServer];
    } else {
        self.quitting = YES;
        [NSApp terminate:nil];
    }
}

- (void)bootstrapServer {
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        if (self.quitting) return;
        NSURL *existing = [self findRunningServer];
        if (existing) {
            self.ownsServer = NO;
            self.serverURL = existing;
            dispatch_async(dispatch_get_main_queue(), ^{
                if (self.quitting) return;
                [self serverReady];
            });
            return;
        }

        NSError *err = nil;
        NSURL *started = [self launchLocalServerError:&err];
        if (started) {
            self.serverURL = started;
            dispatch_async(dispatch_get_main_queue(), ^{
                if (self.quitting) return;
                [self serverReady];
            });
        } else {
            NSString *msg = err ? [NSString stringWithFormat:@"启动失败：%@", err.localizedDescription] : @"启动失败";
            dispatch_async(dispatch_get_main_queue(), ^{
                if (self.quitting) return;
                [self showMainWindow];
                [self showSplash:msg isError:YES];
            });
        }
    });
}

- (void)stopOwnedServer {
    if (self.ownsServer && self.serverTask && self.serverTask.isRunning) {
        self.serverTask.terminationHandler = nil;
        [self.serverTask terminate];
    }
    [self resetServerResources];
}

- (void)showSplash:(NSString *)message isError:(BOOL)isError {
    NSString *color = isError ? @"#d9382e" : @"#1d1d1f";
    NSString *esc = [[message stringByReplacingOccurrencesOfString:@"&" withString:@"&amp;"]
                     stringByReplacingOccurrencesOfString:@"<" withString:@"&lt;"];
    NSString *html = [NSString stringWithFormat:
        @"<!doctype html><html lang='zh-CN'><head><meta charset='utf-8'><style>"
        "body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;"
        "background:#f5f5f7;font-family:-apple-system,'PingFang SC',sans-serif;color:#1d1d1f;}"
        ".box{background:rgba(255,255,255,.78);padding:28px 34px;border-radius:22px;"
        "border:1px solid rgba(0,0,0,.06);box-shadow:0 1px 3px rgba(0,0,0,.05),0 18px 50px rgba(0,0,0,.08);"
        "-webkit-backdrop-filter:blur(22px) saturate(180%%);backdrop-filter:blur(22px) saturate(180%%);"
        "text-align:center;max-width:460px;}"
        "h1{margin:0 0 10px;font-size:22px;color:#0071e3;letter-spacing:-.02em;}"
        "p{margin:0;font-size:14px;color:%@;line-height:1.6;}"
        "</style></head><body><div class='box'><h1>轻松日程</h1><p>%@</p></div></body></html>",
        color, esc];
    [self.webView loadHTMLString:html baseURL:nil];
}

#pragma mark - WKNavigationDelegate & WKUIDelegate

- (BOOL)isInternalURL:(NSURL *)url {
    return [url.scheme isEqualToString:self.serverURL.scheme] && [url.host isEqualToString:self.serverURL.host]
        && [url.port isEqual:self.serverURL.port];
}

- (void)webView:(__unused WKWebView *)webView decidePolicyForNavigationAction:(WKNavigationAction *)navigationAction decisionHandler:(void (^)(WKNavigationActionPolicy))decisionHandler {
    NSURL *url = navigationAction.request.URL;
    if (url && ([url.scheme isEqualToString:@"http"] || [url.scheme isEqualToString:@"https"]) && ![self isInternalURL:url]) {
        [[NSWorkspace sharedWorkspace] openURL:url];
        decisionHandler(WKNavigationActionPolicyCancel);
        return;
    }
    decisionHandler(WKNavigationActionPolicyAllow);
}

- (WKWebView *)webView:(WKWebView *)webView createWebViewWithConfiguration:(__unused WKWebViewConfiguration *)configuration forNavigationAction:(WKNavigationAction *)navigationAction windowFeatures:(__unused WKWindowFeatures *)windowFeatures {
    NSURL *url = navigationAction.request.URL;
    if (url) {
        if ([self isInternalURL:url]) {
            [webView loadRequest:[NSURLRequest requestWithURL:url]];
        } else {
            [[NSWorkspace sharedWorkspace] openURL:url];
        }
    }
    return nil;
}

- (void)webView:(__unused WKWebView *)webView runJavaScriptAlertPanelWithMessage:(NSString *)message initiatedByFrame:(__unused WKFrameInfo *)frame completionHandler:(void (^)(void))completionHandler {
    NSAlert *alert = [[NSAlert alloc] init];
    alert.messageText = @"轻松日程";
    alert.informativeText = message ?: @"";
    [alert addButtonWithTitle:@"知道了"];
    [alert beginSheetModalForWindow:self.window completionHandler:^(__unused NSModalResponse r) {
        completionHandler();
    }];
}

- (void)webView:(__unused WKWebView *)webView runJavaScriptConfirmPanelWithMessage:(NSString *)message initiatedByFrame:(__unused WKFrameInfo *)frame completionHandler:(void (^)(BOOL))completionHandler {
    NSAlert *alert = [[NSAlert alloc] init];
    alert.messageText = @"轻松日程";
    alert.informativeText = message ?: @"";
    [alert addButtonWithTitle:@"确定"];
    [alert addButtonWithTitle:@"取消"];
    [alert beginSheetModalForWindow:self.window completionHandler:^(NSModalResponse r) {
        completionHandler(r == NSAlertFirstButtonReturn);
    }];
}

@end

int main(__unused int argc, __unused const char *argv[]) {
    @autoreleasepool {
        NSApplication *app = [NSApplication sharedApplication];
        [app setActivationPolicy:NSApplicationActivationPolicyRegular];
        QingsongAppDelegate *delegate = [[QingsongAppDelegate alloc] init];
        app.delegate = delegate;
        [app run];
    }
    return 0;
}
