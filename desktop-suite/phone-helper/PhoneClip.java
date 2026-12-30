import android.app.KeyguardManager;
import android.content.ClipData;
import android.content.ClipDescription;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.ContextWrapper;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;
import java.io.BufferedReader;
import java.io.File;
import java.io.InputStreamReader;

/**
 * The phone's clipboard, text only. Prints "DW|kind|text" (base64) at the start and after every change; kind is "text",
 * "secret" for text an app marked as sensitive, "none", or "locked" when
 * Android hides it because the phone is locked. Every line read from stdin is base64 text to put on the
 * clipboard, answered with "DW|set|". Ends when stdin closes, so nothing stays behind when the Mac goes away.
 * Runs through app_process as the adb shell user, which may use the clipboard in the background. It is not an app.
 */
public final class PhoneClip {
    private static final int MOST = 200_000;

    /** The system service checks that the caller's package belongs to the shell user. */
    private static final class ShellContext extends ContextWrapper {
        ShellContext(Context base) { super(base); }
        @Override public String getPackageName() { return "com.android.shell"; }
        @Override public String getOpPackageName() { return "com.android.shell"; }
        @Override public Context getApplicationContext() { return this; }
    }

    public static void main(String[] args) throws Exception {
        new File(System.getenv("CLASSPATH")).delete();
        Looper.prepareMainLooper();
        Class<?> thread = Class.forName("android.app.ActivityThread");
        Object main = thread.getMethod("systemMain").invoke(null);
        Context context = new ShellContext((Context) thread.getMethod("getSystemContext").invoke(main));
        Handler handler = new Handler(Looper.getMainLooper());
        java.lang.reflect.Constructor<ClipboardManager> make = ClipboardManager.class.getDeclaredConstructor(Context.class, Handler.class);
        make.setAccessible(true);
        ClipboardManager clipboard = make.newInstance(context, handler);
        clipboard.addPrimaryClipChangedListener(() -> show(clipboard, context));
        show(clipboard, context);
        new Thread(() -> {
            try (BufferedReader in = new BufferedReader(new InputStreamReader(System.in, "US-ASCII"))) {
                for (String line; (line = in.readLine()) != null; ) {
                    String text = new String(Base64.decode(line, Base64.DEFAULT), "UTF-8");
                    clipboard.setPrimaryClip(ClipData.newPlainText("", text));
                    say("set", "");
                }
            } catch (Exception e) {
                System.err.println(e);
                System.exit(1);
            }
            System.exit(0);
        }).start();
        Looper.loop();
    }

    private static void show(ClipboardManager clipboard, Context context) {
        try {
            ClipData clip = clipboard.getPrimaryClip();
            CharSequence text = clip == null || clip.getItemCount() == 0 ? null : clip.getItemAt(0).getText();
            if (clip == null && context.getSystemService(KeyguardManager.class).isDeviceLocked()) { say("locked", ""); return; }
            if (text == null || text.length() == 0 || text.length() > MOST) { say("none", ""); return; }
            ClipDescription about = clip.getDescription();
            boolean secret = about.getExtras() != null && about.getExtras().getBoolean("android.content.extra.IS_SENSITIVE");
            say(secret ? "secret" : "text", text.toString());
        } catch (Exception e) {
            System.err.println(e);
            say("none", "");
        }
    }

    private static synchronized void say(String kind, String text) {
        byte[] bytes = text.getBytes(java.nio.charset.StandardCharsets.UTF_8);
        System.out.println("DW|" + kind + "|" + Base64.encodeToString(bytes, Base64.NO_WRAP));
        System.out.flush();
    }
}
