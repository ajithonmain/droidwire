import android.content.Context;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.drawable.Drawable;
import android.os.Looper;
import android.util.Base64;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.PrintStream;

/**
 * Prints the name and icon of the packages given as arguments, one line each: "DW|package|name|png", the last two in
 * base64. Runs on the phone for a moment through app_process, as the adb shell user. It is not an app: nothing is
 * installed, it asks for no permission, and its file is deleted before the first line is printed.
 */
public final class AppIcons {
    private static final int SIZE = 108;

    public static void main(String[] packages) throws Exception {
        new File(System.getenv("CLASSPATH")).delete();
        Looper.prepareMainLooper();
        Class<?> thread = Class.forName("android.app.ActivityThread");
        Object main = thread.getMethod("systemMain").invoke(null);
        PackageManager pm = ((Context) thread.getMethod("getSystemContext").invoke(main)).getPackageManager();
        PrintStream out = System.out;
        for (String name : packages) {
            try {
                ApplicationInfo app = pm.getApplicationInfo(name, 0);
                String label = String.valueOf(pm.getApplicationLabel(app));
                out.println("DW|" + name + "|" + encode(label.getBytes("UTF-8")) + "|" + encode(draw(pm.getApplicationIcon(app))));
            } catch (Exception | LinkageError | OutOfMemoryError e) {
                // This one keeps its letter; the others still get their icon
            }
        }
        out.flush();
        // Threads started by systemMain would keep the process alive
        System.exit(0);
    }

    private static byte[] draw(Drawable icon) {
        Bitmap picture = Bitmap.createBitmap(SIZE, SIZE, Bitmap.Config.ARGB_8888);
        icon.setBounds(0, 0, SIZE, SIZE);
        icon.draw(new Canvas(picture));
        ByteArrayOutputStream png = new ByteArrayOutputStream();
        picture.compress(Bitmap.CompressFormat.PNG, 100, png);
        picture.recycle();
        return png.toByteArray();
    }

    private static String encode(byte[] data) {
        return Base64.encodeToString(data, Base64.NO_WRAP);
    }
}
