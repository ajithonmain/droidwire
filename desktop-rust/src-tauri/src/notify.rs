//! macOS notifications. The first one makes macOS ask the user for permission.

use block2::{DynBlock, RcBlock};
use objc2::rc::Retained;
use objc2::runtime::{Bool, NSObject, NSObjectProtocol, ProtocolObject};
use objc2::{define_class, msg_send, AnyThread};
use objc2_foundation::{NSBundle, NSError, NSString};
use objc2_user_notifications::{
    UNAuthorizationOptions, UNMutableNotificationContent, UNNotification, UNNotificationPresentationOptions, UNNotificationRequest, UNNotificationSound,
    UNUserNotificationCenter, UNUserNotificationCenterDelegate,
};
use std::sync::Mutex;
use tokio::sync::oneshot;

define_class!(
    // SAFETY: NSObject has no subclassing requirements, and the class holds no state.
    #[unsafe(super(NSObject))]
    #[name = "DroidwireNotificationPresenter"]
    struct Presenter;

    unsafe impl NSObjectProtocol for Presenter {}

    unsafe impl UNUserNotificationCenterDelegate for Presenter {
        // Without this, macOS shows nothing while Droidwire is the app in front
        #[unsafe(method(userNotificationCenter:willPresentNotification:withCompletionHandler:))]
        fn will_present(&self, _center: &UNUserNotificationCenter, _n: &UNNotification, done: &DynBlock<dyn Fn(UNNotificationPresentationOptions)>) {
            done.call((UNNotificationPresentationOptions::Banner | UNNotificationPresentationOptions::List | UNNotificationPresentationOptions::Sound,));
        }
    }
);

/// Outside an .app the notification centre throws instead of failing, so this is checked first.
fn bundled() -> bool {
    NSBundle::mainBundle().bundlePath().to_string().ends_with(".app")
}

pub fn setup() {
    if !bundled() {
        return;
    }
    // SAFETY: plain init of our own class.
    let presenter: Retained<Presenter> = unsafe { msg_send![Presenter::alloc(), init] };
    UNUserNotificationCenter::currentNotificationCenter().setDelegate(Some(ProtocolObject::from_ref(&*presenter)));
    std::mem::forget(presenter); // the centre keeps only a weak reference; it lives as long as the app
}

type Done = Mutex<Option<oneshot::Sender<Result<(), String>>>>;

fn finish(done: &Done, result: Result<(), String>) {
    if let Some(tx) = done.lock().unwrap().take() {
        let _ = tx.send(result);
    }
}

fn describe(error: *mut NSError) -> Option<String> {
    // SAFETY: the framework passes nil or a valid error for the length of the call.
    unsafe { error.as_ref() }.map(|e| e.localizedDescription().to_string())
}

pub fn send(title: String, body: String) -> oneshot::Receiver<Result<(), String>> {
    let (tx, rx) = oneshot::channel();
    if !bundled() {
        let _ = tx.send(Err("Notifications need the packaged app".into()));
        return rx;
    }
    let done: std::sync::Arc<Done> = std::sync::Arc::new(Mutex::new(Some(tx)));
    let asked = RcBlock::new(move |granted: Bool, error: *mut NSError| {
        if !granted.as_bool() {
            return finish(&done, Err(describe(error).unwrap_or_else(|| "Notifications are turned off for Droidwire".into())));
        }
        let content = UNMutableNotificationContent::new();
        content.setTitle(&NSString::from_str(&title));
        content.setBody(&NSString::from_str(&body));
        content.setSound(Some(&UNNotificationSound::defaultSound()));
        let id = NSString::from_str(&format!("transfers-{}", chrono::Utc::now().timestamp_micros()));
        let request = UNNotificationRequest::requestWithIdentifier_content_trigger(&id, &content, None);
        let done = done.clone();
        let added = RcBlock::new(move |error: *mut NSError| finish(&done, describe(error).map_or(Ok(()), Err)));
        UNUserNotificationCenter::currentNotificationCenter().addNotificationRequest_withCompletionHandler(&request, Some(&added));
    });
    UNUserNotificationCenter::currentNotificationCenter()
        .requestAuthorizationWithOptions_completionHandler(UNAuthorizationOptions::Alert | UNAuthorizationOptions::Sound, &asked);
    rx
}
