import android.app.WallpaperManager;
import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.LinearGradient;
import android.graphics.Paint;
import android.graphics.Point;
import android.graphics.Shader;
import android.hardware.HardwareBuffer;
import android.os.Handler;
import android.os.Looper;
import android.os.ParcelFileDescriptor;
import android.view.Display;
import android.view.SurfaceControl;
import java.lang.reflect.Constructor;

/**
 * The picture behind the windows of DeskShell. Its display has no home screen: the phone would add its navigation gestures
 * with it, and those take every drag to the side for "back". So the wallpaper is put under all windows from here.
 */
final class Backdrop {
    /** Kept, because the picture goes away with it. */
    private static SurfaceControl surface;
    static Bitmap picture;

    static void show(Context shell, Display display, Point size) throws Exception {
        Bitmap made = Bitmap.createBitmap(size.x, size.y, Bitmap.Config.ARGB_8888);
        Canvas canvas = new Canvas(made);
        Paint paint = new Paint(Paint.FILTER_BITMAP_FLAG | Paint.DITHER_FLAG);
        Bitmap wallpaper = wallpaper(shell);
        if (wallpaper == null) {
            paint.setShader(new LinearGradient(0, 0, size.x, size.y, 0xFF1B2A24, 0xFF0A0A0A, Shader.TileMode.CLAMP));
            canvas.drawPaint(paint);
        } else {
            float scale = Math.max(size.x / (float) wallpaper.getWidth(), size.y / (float) wallpaper.getHeight());
            canvas.translate((size.x - wallpaper.getWidth() * scale) / 2, (size.y - wallpaper.getHeight() * scale) / 2);
            canvas.scale(scale, scale);
            canvas.drawBitmap(wallpaper, 0, 0, paint);
        }
        picture = made.copy(Bitmap.Config.HARDWARE, false);
        HardwareBuffer buffer = (HardwareBuffer) Bitmap.class.getMethod("getHardwareBuffer").invoke(picture);
        SurfaceControl.Builder builder = new SurfaceControl.Builder().setName("DroidwireBackdrop");
        builder.getClass().getMethod("setBLASTLayer").invoke(builder);
        surface = builder.build();
        SurfaceControl.Transaction t = new SurfaceControl.Transaction();
        int stack = (Integer) Display.class.getMethod("getLayerStack").invoke(display);
        t.getClass().getMethod("setLayerStack", SurfaceControl.class, int.class).invoke(t, surface, stack);
        t.getClass().getMethod("setBuffer", SurfaceControl.class, HardwareBuffer.class).invoke(t, surface, buffer);
        t.setLayer(surface, -1).setVisibility(surface, true).apply();
    }

    /** Null for a moving wallpaper and wherever the phone does not hand it out. */
    private static Bitmap wallpaper(Context shell) {
        try {
            Object service = Class.forName("android.app.IWallpaperManager$Stub").getMethod("asInterface", android.os.IBinder.class)
                .invoke(null, Class.forName("android.os.ServiceManager").getMethod("getService", String.class).invoke(null, "wallpaper"));
            Constructor<?> made = WallpaperManager.class.getDeclaredConstructor(Class.forName("android.app.IWallpaperManager"), Context.class, Handler.class);
            made.setAccessible(true);
            WallpaperManager manager = (WallpaperManager) made.newInstance(service, shell, new Handler(Looper.getMainLooper()));
            try (ParcelFileDescriptor file = manager.getWallpaperFile(WallpaperManager.FLAG_SYSTEM)) {
                return file == null ? null : BitmapFactory.decodeFileDescriptor(file.getFileDescriptor());
            }
        } catch (Exception | LinkageError | OutOfMemoryError e) {
            e.printStackTrace();
            return null;
        }
    }
}
