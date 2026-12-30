import android.content.Context;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.graphics.PixelFormat;
import android.graphics.Path;
import android.graphics.Rect;
import android.graphics.RectF;
import android.graphics.drawable.Drawable;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.text.TextPaint;
import android.text.TextUtils;
import android.view.Display;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.WindowManager;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/**
 * Title bars and rounded frames for the windows of DeskShell. The phone draws small round buttons into a strip at the top of
 * every free window; the title lies over that strip. Nobody but the system can round the corners of a window, so a thin
 * frame in the app's own colour goes around it, wide enough that the square corner stays inside the round one.
 * Everything is drawn into one layer above all windows, and what another window covers is cut out of it. The layer lets
 * every touch through; invisible windows over the titles take the ones that are meant for them.
 */
final class TitleBars {
    /** The shell user may show these. An ordinary overlay is counted per app, which fails for a program that is none. */
    private static final int TYPE_SYSTEM_DIALOG = 2008;
    /** Without it Android distrusts a layer over an app and drops the touches. */
    private static final int TRUSTED = 0x20000000;
    private static final int BUTTONS = 3;
    private static final long DOUBLE_MS = 350;
    private static final int AHEAD_MS = 32;

    private static final class Face {
        String name;
        Drawable icon;
    }

    private final Context context;
    private final WindowManager manager;
    private final PackageManager packages;
    private final Map<String, Face> faces = new HashMap<>();
    private final List<Handle> handles = new ArrayList<>();
    private final float dp = DeskShell.dp;
    private final int height = Math.round(38 * dp);
    private final float radius = 13 * dp;
    /** The least that keeps a square corner inside a round one is 0.293 of the radius. */
    private final int frame = Math.round(0.32f * radius);
    private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final TextPaint text = new TextPaint(Paint.ANTI_ALIAS_FLAG);
    private final Layer layer;
    private final List<Ghost> ghosts = new ArrayList<>();
    private boolean dark = true;
    /** The windows as last shown, with the changes of a drag. */
    private List<DeskShell.Win> all = new ArrayList<>();
    private String drawn = "";
    private String stacked = "";
    private int hoverId;
    private int hover = -1;
    private int pressed = -1;
    private DeskShell.Win pressedOn;
    private DeskShell.Win dragged;
    private boolean moved;
    private boolean carriedOnce;
    private float downX;
    private float downY;
    private Rect start;
    private long tapped;
    private int tappedId;
    /** Where the dragged window would go if it was let go now. */
    private String target;
    private Snaps snaps;
    private Rect wanted;
    private boolean ticking;
    private final Handler moves;
    private final Handler later = new Handler(Looper.getMainLooper());

    TitleBars(Context system, Display display) {
        // Apps get the fonts from the process they are copied from; this program has to load them, or drawing text ends it
        try {
            android.graphics.Typeface.class.getMethod("loadPreinstalledSystemFontMap").invoke(null);
        } catch (ReflectiveOperationException e) {
            // Before Android 12 they load by themselves
        }
        android.os.HandlerThread thread = new android.os.HandlerThread("moves");
        thread.start();
        moves = new Handler(thread.getLooper());
        context = system.createDisplayContext(display);
        manager = (WindowManager) context.getSystemService(Context.WINDOW_SERVICE);
        packages = system.getPackageManager();
        text.setTextSize(13 * dp);
        paint.setStrokeCap(Paint.Cap.ROUND);
        layer = new Layer(context);
        // Down to the end of the display, because windows may hang over the lower edge
        Rect everything = new Rect(0, 0, DeskShell.area.right, DeskShell.bottom);
        manager.addView(layer, params(everything, WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE));
    }

    private static WindowManager.LayoutParams params(Rect at, int more) {
        WindowManager.LayoutParams p = new WindowManager.LayoutParams(at.width(), at.height(), at.left, at.top, TYPE_SYSTEM_DIALOG,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE | WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL | WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS
                | WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN | WindowManager.LayoutParams.FLAG_HARDWARE_ACCELERATED | more,
            PixelFormat.TRANSLUCENT);
        p.gravity = Gravity.TOP | Gravity.LEFT;
        p.setTitle("DroidwireTitle");
        p.windowAnimations = 0;
        try {
            java.lang.reflect.Field flags = WindowManager.LayoutParams.class.getField("privateFlags");
            flags.setInt(p, flags.getInt(p) | TRUSTED);
        } catch (ReflectiveOperationException e) {
            // Before Android 12 there is no such distrust
        }
        return p;
    }

    void remove() {
        List<View> views = new ArrayList<>(handles);
        views.add(layer);
        hideSnaps();
        for (View v : views) try { manager.removeViewImmediate(v); } catch (RuntimeException e) { /* never got a window */ }
        handles.clear();
    }

    void dark(boolean on) {
        dark = on;
        layer.invalidate();
    }

    // --- opening, closing and all between ------------------------------------------------

    /**
     * Stands in for a window while it moves. Nobody but the system can move the picture of a window, so its last picture, or the
     * icon of an app that has none yet, is drawn here with the same frame, and the window changes unseen underneath.
     */
    private final class Ghost {
        DeskShell.Win win;
        Bitmap picture;
        RectF from;
        RectF to;
        float alphaFrom = 1;
        float alphaTo = 1;
        /** The frame keeps its measures while the window gets another size; otherwise all of it grows. */
        boolean stretch;
        /** The window itself is not drawn meanwhile. */
        boolean instead;
        int delay;
        int length;
        /** Before it moves, and when it has arrived. */
        DeskShell.Work early;
        DeskShell.Work late;
        /** Stays until told that the window is there, but not longer than this. */
        int patience;
        /** Follows the pointer. */
        boolean held;
        boolean opening;
        final long made = SystemClock.uptimeMillis();
        long begun;
        long arrived;
        /** It cannot have arrived before this. */
        long earliest;
        /** The app went on to another of its screens while it started. */
        boolean turned;
        long released;
        final Path front = new Path();

        void run(boolean end) {
            DeskShell.Work a = early;
            early = null;
            if (a != null) DeskShell.attempt(a);
            if (!end) return;
            DeskShell.Work b = late;
            late = null;
            if (b != null) DeskShell.attempt(b);
        }
    }

    private final Map<String, Rect> places = new HashMap<>();
    private final Map<String, Long> opened = new HashMap<>();
    private Bitmap cover;
    private long coverSince;
    private long coverNeeded;
    /** When there was no picture to be had, or it stayed too long. */
    private long coverless;
    private static final int MOVE_MS = 190;
    private static final int FADE_MS = 110;

    private Ghost ghost(DeskShell.Win w, Bitmap picture) {
        Ghost g = new Ghost();
        g.win = w.copy();
        g.picture = picture;
        g.from = new RectF(w.bounds);
        g.to = new RectF(w.bounds);
        g.length = MOVE_MS;
        ghosts.add(g);
        layer.invalidate();
        return g;
    }

    /** The picture of a window that is being dragged: the window itself is out of sight. */
    Bitmap held(int id) {
        for (Ghost g : ghosts) if (g.held && g.win.id == id) return g.picture;
        return null;
    }

    private Ghost carried(int id) {
        for (Ghost g : ghosts) if (g.held && g.win.id == id) return g;
        return null;
    }

    /** The app and the frame come from two programs and never move quite together, so while a window is dragged one picture of both does. */
    private void carry(DeskShell.Win w) {
        if (carried(w.id) != null) return;
        Bitmap picture = DeskShell.picture(w.id);
        if (picture == null) return;
        settle(w.id);
        w.focused = true;
        Ghost g = ghost(w, picture);
        g.held = g.stretch = g.instead = true;
        g.delay = AHEAD_MS + 8;
        g.length = 1;
        g.early = () -> {
            // Its size may be another one than before, after a snap
            Rect out = new Rect(0, 0, start.width(), start.height());
            out.offsetTo(DeskShell.area.left, DeskShell.bottom + height);
            DeskShell.place(w, out);
            w.bounds = new Rect(wanted == null ? start : wanted);
        };
    }

    private void putDown(DeskShell.Win w, Rect at) throws Exception {
        Ghost g = carried(w.id);
        if (g == null) {
            DeskShell.place(w, at);
            return;
        }
        g.run(false);
        g.held = false;
        g.from = g.to = new RectF(at);
        g.begun = 0;
        // The picture has to be there first
        g.early = () -> DeskShell.place(w, at);
        g.patience = 5000;
        g.arrived = SystemClock.uptimeMillis() + 110;
        layer.invalidate();
    }

    void settle(int id) {
        for (Ghost g : new ArrayList<>(ghosts)) if (g.win.id == id && id != 0) { ghosts.remove(g); g.run(true); }
    }

    private static RectF scaled(Rect r, float by) {
        RectF s = new RectF(r);
        s.inset(r.width() * (1 - by) / 2, r.height() * (1 - by) / 2);
        return s;
    }

    /** Towards the middle of the taskbar. */
    private static RectF down(Rect r) {
        float w = r.width() * 0.25f;
        float h = r.height() * 0.25f;
        float x = DeskShell.area.width() / 2f;
        return new RectF(x - w / 2, DeskShell.bottom - h / 2, x + w / 2, DeskShell.bottom + h / 2);
    }

    void opening(String pkg, Rect at, DeskShell.Work begin) {
        // Before anything of the app can be seen: its first picture often comes at another place or in another size
        if (cover == null && ghosts.isEmpty()) {
            cover = DeskShell.desktop();
            coverSince = SystemClock.uptimeMillis();
        }
        DeskShell.Win w = new DeskShell.Win();
        w.pkg = pkg;
        w.title = "";
        w.visible = w.focused = w.free = true;
        w.bounds = new Rect(at);
        w.night = (context.getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES;
        Ghost g = ghost(w, null);
        g.from = scaled(at, 0.88f);
        g.alphaFrom = 0;
        g.length = 150;
        g.patience = 5000;
        g.opening = true;
        // Afterwards and not in the thread that draws: while an app starts, the phone is too busy for smooth steps
        g.late = () -> moves.post(() -> DeskShell.attempt(begin));
        places.put(pkg, new Rect(at));
        opened.put(pkg, SystemClock.uptimeMillis());
    }

    void leaving(DeskShell.Win w, boolean down, DeskShell.Work gone, Bitmap picture) {
        Ghost g = ghost(w, picture);
        for (DeskShell.Win one : all) {
            if (one.id == w.id) break;
            if (one.visible) g.front.addRoundRect(new RectF(outer(one)), radius, radius, Path.Direction.CW);
        }
        g.to = down ? down(w.bounds) : scaled(w.bounds, 0.88f);
        g.alphaTo = 0;
        g.delay = AHEAD_MS + 8;
        g.instead = true;
        g.early = gone;
    }

    void returning(DeskShell.Win w, DeskShell.Work raise, Bitmap picture) {
        w.focused = true;
        Ghost g = ghost(w, picture);
        g.from = down(w.bounds);
        g.alphaFrom = 0;
        g.instead = true;
        g.late = raise;
        g.patience = 1500;
    }

    void resize(DeskShell.Win w, Rect from, Rect to, DeskShell.Work place, Bitmap picture) {
        w.focused = true;
        Ghost g = ghost(w, picture);
        g.from = new RectF(from);
        g.to = new RectF(to);
        g.stretch = true;
        g.instead = true;
        // The window is always the smaller one of the two, so that it cannot be seen behind
        if (to.contains(from)) g.late = place;
        else {
            g.early = place;
            g.delay = AHEAD_MS + 8;
        }
        g.patience = 160;
    }

    /** A window of this app, first seen then, is there with its first picture. */
    void arrived(String pkg, long since) {
        for (Ghost g : ghosts) if (g.win.id == 0 && g.arrived == 0 && g.win.pkg.equals(pkg) && since >= g.made) g.arrived = Math.max(SystemClock.uptimeMillis() + (g.turned ? 260 : 0), g.earliest);
    }

    /** It was put somewhere else. Android tells the new place at once, but shows the window there clearly later. */
    void placed(String pkg) {
        waits(pkg);
        for (Ghost g : ghosts) if (g.opening && g.released == 0 && g.win.pkg.equals(pkg)) g.earliest = SystemClock.uptimeMillis() + 220;
    }

    /** It shows another of its screens. Android slides that one in from the side for almost half a second. */
    void turned(String pkg) {
        waits(pkg);
        for (Ghost g : ghosts) if (g.opening && g.released == 0 && g.win.pkg.equals(pkg)) g.turned = true;
    }

    /** It is not ready after all. */
    void waits(String pkg) {
        for (Ghost g : ghosts) if (g.opening && g.released == 0 && g.win.pkg.equals(pkg)) g.arrived = 0;
    }

    /** Whether this window came because of the last time the app was opened from here. */
    boolean opened(String pkg, long since) {
        Long at = opened.get(pkg);
        return at != null && since >= at && since - at < 6000;
    }

    /** Some app is still on its way. */
    private boolean expecting(long now) {
        for (Ghost g : ghosts) if (g.opening && g.released == 0 && (g.arrived == 0 ? now - g.made < g.patience : now - g.arrived < 260)) return true;
        return false;
    }

    /** Where the app that is being opened is expected. */
    Rect place(String pkg) {
        Long since = opened.get(pkg);
        return since == null || SystemClock.uptimeMillis() - since > 6000 ? null : new Rect(places.get(pkg));
    }

    /** While a window has the size of the whole desktop and is about to get its own, the desktop stays as it was. */
    void cover(boolean on) {
        long now = SystemClock.uptimeMillis();
        if (on && cover == null && now - coverless > 1500) {
            cover = DeskShell.desktop();
            coverSince = now;
            coverless = now;
            layer.invalidate();
        }
        if (on) coverNeeded = now;
        // The app needs a moment to draw itself in its new size
        if (cover != null && (now - coverNeeded > 180 && !expecting(now) || now - coverSince > 2500)) {
            cover = null;
            coverless = now - coverSince > 2500 ? now : 0;
            layer.invalidate();
        }
    }

    boolean waiting() { return !ghosts.isEmpty() || cover != null; }

    private boolean replaced(DeskShell.Win w) {
        for (Ghost g : ghosts) if (g.instead && g.win.id == w.id) return true;
        return false;
    }

    /** While a window is dragged, its place comes from the pointer and not from Android, which is a little behind. */
    void show(List<DeskShell.Win> next) {
        if (dragged != null) {
            boolean there = false;
            for (DeskShell.Win w : next) if (w.id == dragged.id) { w.bounds = new Rect(dragged.bounds); there = true; }
            if (!there) dragged = null;
        }
        all = next;
        for (Ghost g : ghosts) for (DeskShell.Win w : next) {
            // Back from the taskbar, and there again
            if (g.win.id == w.id && g.instead && !g.stretch && g.late == null && g.alphaTo > 0 && g.arrived == 0 && w.visible) g.arrived = SystemClock.uptimeMillis();
        }
        StringBuilder order = new StringBuilder();
        for (DeskShell.Win w : next) if (w.visible) order.append(w.id).append(' ');
        if (!order.toString().equals(stacked)) restack();
        stacked = order.toString();
        List<Rect> covers = new ArrayList<>();
        StringBuilder now = new StringBuilder();
        int used = 0;
        for (DeskShell.Win w : next) {
            if (!w.visible || w.pending) continue;
            now.append(w.id).append(replaced(w)).append(w.focused).append(w.free).append(w.color).append(w.bounds).append(DeskShell.snapped(w));
            if (w.free) {
                List<Rect> open = new ArrayList<>();
                open.add(new Rect(w.bounds.left, w.bounds.top, w.bounds.right, w.bounds.top + height));
                for (Rect c : covers) open = without(open, c);
                for (Rect r : open) {
                    if (used == handles.size()) handles.add(new Handle(context));
                    handles.get(used++).show(w, r);
                }
            }
            covers.add(outer(w));
        }
        // The one that is held may be among the spare ones, and without it the drag would end
        while (dragged == null && handles.size() > used) manager.removeViewImmediate(handles.remove(handles.size() - 1));
        if (!now.toString().equals(drawn)) layer.invalidate();
        drawn = now.toString();
    }

    /** With its frame. A window on a half or on everything has none: there is no room around it. */
    private Rect outer(DeskShell.Win w) {
        Rect r = new Rect(w.bounds);
        if (w.free && !DeskShell.snapped(w)) r.inset(-frame, -frame);
        return r;
    }

    private static List<Rect> without(List<Rect> from, Rect hole) {
        List<Rect> left = new ArrayList<>();
        for (Rect r : from) {
            if (!Rect.intersects(r, hole)) { left.add(r); continue; }
            int top = Math.max(r.top, hole.top);
            int bottom = Math.min(r.bottom, hole.bottom);
            if (r.top < hole.top) left.add(new Rect(r.left, r.top, r.right, hole.top));
            if (r.bottom > hole.bottom) left.add(new Rect(r.left, hole.bottom, r.right, r.bottom));
            if (r.left < hole.left) left.add(new Rect(r.left, top, hole.left, bottom));
            if (r.right > hole.right) left.add(new Rect(hole.right, top, r.right, bottom));
        }
        return left;
    }

    private Face face(DeskShell.Win w) {
        Face known = faces.get(w.pkg);
        if (known != null) return known;
        Face face = new Face();
        try {
            face.name = String.valueOf(packages.getApplicationLabel(packages.getApplicationInfo(w.pkg, 0)));
            face.icon = packages.getApplicationIcon(w.pkg);
        } catch (Exception | LinkageError | OutOfMemoryError e) {
            face.name = w.title.isEmpty() ? w.pkg : w.title;
        }
        faces.put(w.pkg, face);
        return face;
    }

    private float button() { return 40 * dp; }

    private final class Layer extends View {
        Layer(Context context) { super(context); }

        @Override protected void onDraw(Canvas canvas) {
            int whole = canvas.save();
            for (DeskShell.Win w : all) {
                if (!w.visible || w.pending || replaced(w)) continue;
                boolean round = w.free && !DeskShell.snapped(w);
                Path shape = new Path();
                float r = round ? radius : 0;
                shape.addRoundRect(new RectF(outer(w)), r, r, Path.Direction.CW);
                if (w.free) {
                    int mine = canvas.save();
                    canvas.clipOutRect(new Rect(w.bounds.left, w.bounds.top + height, w.bounds.right, w.bounds.bottom));
                    window(canvas, w, shape);
                    canvas.restoreToCount(mine);
                }
                // The next ones are behind this one
                canvas.clipOutPath(shape);
            }
            // Android paints a plain colour behind all windows whenever an app changes its screen, and new windows start at odd
            // places. So the wallpaper lies over everything that is not a window which is ready
            if (Backdrop.picture != null && canvas.isHardwareAccelerated()) {
                paint.setColor(0xFF000000);
                canvas.drawBitmap(Backdrop.picture, 0, 0, paint);
            }
            canvas.restoreToCount(whole);
            shadows(canvas);
            if (cover != null && canvas.isHardwareAccelerated()) {
                paint.setColor(0xFF000000);
                if (Backdrop.picture != null) canvas.drawBitmap(Backdrop.picture, 0, 0, paint);
                canvas.drawBitmap(cover, 0, 0, paint);
            }
            ghosts(canvas);
            Rect to = target == null ? null : DeskShell.side(target);
            if (to == null) return;
            RectF ghost = new RectF(to);
            ghost.inset(8 * dp, 8 * dp);
            paint.setStyle(Paint.Style.FILL);
            paint.setColor(0x3300D84A);
            canvas.drawRoundRect(ghost, radius, radius, paint);
            paint.setStyle(Paint.Style.STROKE);
            paint.setStrokeWidth(2 * dp);
            paint.setColor(0xCC00D84A);
            canvas.drawRoundRect(ghost, radius, radius, paint);
        }

        private void ghosts(Canvas canvas) {
            if (ghosts.isEmpty()) return;
            long now = SystemClock.uptimeMillis();
            for (Ghost g : new ArrayList<>(ghosts)) {
                if (g.begun == 0) g.begun = now;
                long since = now - g.begun;
                if (since >= g.delay && g.early != null) post(() -> g.run(false));
                float t = Math.max(0, Math.min(1, (since - g.delay) / (float) g.length));
                boolean there = t >= 1;
                if (there && g.late != null) post(() -> g.run(true));
                if (there && g.alphaTo == 0) { ghosts.remove(g); continue; }
                long rest = since - g.delay - g.length;
                // An app says it is visible a little before its picture is
                boolean wait = g.held || g.opening && (cover != null || expecting(now) && ghosts.size() == 1);
                if (there && !wait && g.released == 0 && (g.arrived != 0 && now - g.arrived > 90 || rest > g.patience)) {
                    g.released = now;
                    g.instead = false;
                }
                float fade = g.released == 0 ? 1 : 1 - (now - g.released) / (float) FADE_MS;
                if (fade <= 0) { ghosts.remove(g); continue; }
                float eased = g.alphaTo == 0 ? t * t : 1 - (1 - t) * (1 - t) * (1 - t);
                RectF at = new RectF(mix(g.from.left, g.to.left, eased), mix(g.from.top, g.to.top, eased), mix(g.from.right, g.to.right, eased), mix(g.from.bottom, g.to.bottom, eased));
                draw(canvas, g, at, mix(g.alphaFrom, g.alphaTo, eased) * fade);
            }
            postInvalidateOnAnimation();
        }

        private float mix(float a, float b, float t) { return a + (b - a) * t; }

        private void draw(Canvas canvas, Ghost g, RectF at, float alpha) {
            int saved = canvas.save();
            canvas.clipOutPath(g.front);
            DeskShell.Win w = g.win;
            if (g.stretch) w.bounds = new Rect(Math.round(at.left), Math.round(at.top), Math.round(at.right), Math.round(at.bottom));
            else {
                canvas.translate(at.left, at.top);
                canvas.scale(at.width() / w.bounds.width(), at.height() / w.bounds.height());
                canvas.translate(-w.bounds.left, -w.bounds.top);
            }
            RectF edge = new RectF(outer(w));
            Path shape = new Path();
            float r = DeskShell.snapped(w) && !g.stretch ? 0 : radius;
            shape.addRoundRect(edge, r, r, Path.Direction.CW);
            RectF all = new RectF(edge);
            all.inset(-32 * dp, -32 * dp);
            if (alpha < 1) canvas.saveLayerAlpha(all, Math.round(255 * Math.max(0, alpha)));
            // Once it fades, the window below has its own
            if (g.released == 0) {
                int outside = canvas.save();
                canvas.clipOutPath(shape);
                shadow(canvas, edge, r, true);
                canvas.restoreToCount(outside);
            }
            window(canvas, w, shape);
            Rect inside = new Rect(w.bounds.left, w.bounds.top + height, w.bounds.right, w.bounds.bottom);
            canvas.clipPath(shape);
            canvas.clipRect(inside);
            Face face = face(w);
            if (g.picture != null) {
                if (!canvas.isHardwareAccelerated() && g.picture.getConfig() == Bitmap.Config.HARDWARE) g.picture = g.picture.copy(Bitmap.Config.ARGB_8888, false);
                paint.setColor(0xFF000000);
                paint.setFilterBitmap(true);
                // Keeps its proportions: as high as the window, in the middle, and the frame's colour beside it
                float scale = w.bounds.height() / (float) g.picture.getHeight();
                float half = g.picture.getWidth() * scale / 2;
                float middle = w.bounds.exactCenterX();
                canvas.drawBitmap(g.picture, null, new RectF(middle - half, w.bounds.top, middle + half, w.bounds.bottom), paint);
            } else if (face.icon != null) {
                int half = Math.round(56 * dp);
                face.icon.setBounds(inside.centerX() - half, inside.centerY() - half, inside.centerX() + half, inside.centerY() + half);
                face.icon.setAlpha(255);
                face.icon.draw(canvas);
            }
            canvas.restoreToCount(saved);
        }

        /** Each falls on everything behind its window, so it is drawn after all of that. */
        private void shadows(Canvas canvas) {
            int whole = canvas.save();
            for (DeskShell.Win w : all) {
                if (!w.visible || !w.free || w.pending || replaced(w)) continue;
                Path shape = new Path();
                float r = DeskShell.snapped(w) ? 0 : radius;
                RectF at = new RectF(outer(w));
                shape.addRoundRect(at, r, r, Path.Direction.CW);
                canvas.clipOutPath(shape);
                shadow(canvas, at, r, w.focused);
            }
            canvas.restoreToCount(whole);
        }

        private void shadow(Canvas canvas, RectF at, float r, boolean focused) {
            paint.setStyle(Paint.Style.STROKE);
            paint.setStrokeWidth(2 * dp);
            int steps = focused ? 12 : 7;
            for (int i = 0; i < steps; i++) {
                float grow = (i * 2 + 1) * dp;
                float fade = 1 - i / (float) steps;
                paint.setColor(Math.round((focused ? 62 : 40) * fade * fade) << 24);
                canvas.drawRoundRect(new RectF(at.left - grow, at.top - grow + 4 * dp, at.right + grow, at.bottom + grow + 4 * dp), r + grow, r + grow, paint);
            }
        }

        private void window(Canvas canvas, DeskShell.Win w, Path shape) {
            int back = w.color != 0 ? w.color : w.night ? 0xFF202124 : 0xFFF5F5F7;
            boolean light = (0.299 * (back >> 16 & 255) + 0.587 * (back >> 8 & 255) + 0.114 * (back & 255)) > 140;
            int ink = light ? (w.focused ? 0xFF1A1A1C : 0xFF8E8E93) : (w.focused ? 0xFFF5F5F5 : 0xFF8A8A8E);
            paint.setStyle(Paint.Style.FILL);
            paint.setColor(back);
            canvas.drawPath(shape, paint);
            paint.setStyle(Paint.Style.STROKE);
            paint.setStrokeWidth(Math.max(1, dp));
            paint.setColor(light ? 0x33000000 : 0x40FFFFFF);
            canvas.drawPath(shape, paint);
            int saved = canvas.save();
            canvas.clipPath(shape);
            canvas.translate(w.bounds.left, w.bounds.top);
            int width = w.bounds.width();
            Face face = face(w);
            float x = 10 * dp;
            if (face.icon != null) {
                int size = Math.round(18 * dp);
                int top = (height - size) / 2;
                face.icon.setBounds(Math.round(x), top, Math.round(x) + size, top + size);
                face.icon.setAlpha(w.focused ? 255 : 150);
                face.icon.draw(canvas);
                x += size + 8 * dp;
            }
            text.setColor(ink);
            float room = width - BUTTONS * button() - x - 8 * dp;
            if (room > 20 * dp) canvas.drawText(TextUtils.ellipsize(face.name, text, room, TextUtils.TruncateAt.END).toString(), x, (height - text.ascent() - text.descent()) / 2, text);
            for (int i = 0; i < BUTTONS; i++) symbol(canvas, w, i, width - (BUTTONS - i) * button(), ink, light);
            canvas.restoreToCount(saved);
        }

        private void symbol(Canvas canvas, DeskShell.Win w, int which, float left, int ink, boolean light) {
            boolean lit = hoverId == w.id && (which == hover || which == pressed);
            float x = left + button() / 2;
            float y = height / 2f;
            if (lit) {
                paint.setStyle(Paint.Style.FILL);
                paint.setColor(which == 2 ? 0xFFE5484D : light ? 0x1F000000 : 0x2EFFFFFF);
                canvas.drawCircle(x, y, 14 * dp, paint);
            }
            paint.setStyle(Paint.Style.STROKE);
            paint.setStrokeWidth(1.4f * dp);
            paint.setColor(lit && which == 2 ? 0xFFFFFFFF : ink);
            float r = 4.5f * dp;
            if (which == 0) canvas.drawLine(x - r, y, x + r, y, paint);
            else if (which == 1 && DeskShell.snapped(w)) {
                canvas.drawRect(x - r, y - r + 2.5f * dp, x + r - 2.5f * dp, y + r, paint);
                canvas.drawLine(x - r + 2.5f * dp, y - r, x + r, y - r, paint);
                canvas.drawLine(x + r, y - r, x + r, y + r - 2.5f * dp, paint);
            } else if (which == 1) canvas.drawRect(x - r, y - r, x + r, y + r, paint);
            else {
                canvas.drawLine(x - r, y - r, x + r, y + r, paint);
                canvas.drawLine(x + r, y - r, x - r, y + r, paint);
            }
        }
    }

    /** Takes the pointer over the part of a title that nothing covers; usually all of it. */
    private final class Handle extends View {
        private DeskShell.Win win;
        private Rect at;

        Handle(Context context) { super(context); }

        void show(DeskShell.Win w, Rect place) {
            boolean fresh = at == null;
            boolean same = place.equals(at);
            // The one that is held must stay with its window until the button is released
            win = w;
            at = place;
            if (fresh) manager.addView(this, params(place, 0));
            else if (!same) manager.updateViewLayout(this, params(place, 0));
        }

        private int buttonAt(MotionEvent e) {
            float right = win.bounds.right - (at.left + e.getX());
            int i = BUTTONS - 1 - (int) Math.floor(right / button());
            return right >= 0 && i >= 0 && e.getY() >= 0 && e.getY() < getHeight() ? i : -1;
        }

        private void light(int which) {
            if (which != hover || hoverId != win.id) layer.invalidate();
            if (which == 1 && hover != 1 && pressed < 0) {
                DeskShell.Win on = win;
                later.removeCallbacksAndMessages(null);
                later.postDelayed(() -> { if (hover == 1 && hoverId == on.id && pressed < 0) showSnaps(on); }, 450);
            } else if (which != 1 && snaps != null) snaps.leaveSoon();
            hover = which;
            hoverId = win.id;
        }

        @Override public boolean onHoverEvent(MotionEvent e) {
            light(e.getActionMasked() == MotionEvent.ACTION_HOVER_EXIT ? -1 : buttonAt(e));
            return true;
        }

        @Override public boolean onTouchEvent(MotionEvent e) {
            switch (e.getActionMasked()) {
                case MotionEvent.ACTION_DOWN:
                    hideSnaps();
                    pressed = buttonAt(e);
                    light(pressed);
                    pressedOn = win;
                    if (pressed >= 0) return true;
                    dragged = win;
                    moved = false;
                    carriedOnce = false;
                    downX = e.getRawX();
                    downY = e.getRawY();
                    start = new Rect(win.bounds);
                    wanted = null;
                    if (!win.focused) DeskShell.attempt(() -> DeskShell.front(win.id));
                    return true;
                case MotionEvent.ACTION_MOVE:
                    if (dragged != null) drag(e.getRawX(), e.getRawY());
                    return true;
                case MotionEvent.ACTION_UP: {
                    int which = pressed;
                    pressed = -1;
                    light(-1);
                    if (which < 0) drop(e.getRawX(), e.getRawY(), e.getEventTime());
                    else if (win.id == pressedOn.id && buttonAt(e) == which) press(pressedOn, which);
                    return true;
                }
                case MotionEvent.ACTION_CANCEL:
                    pressed = -1;
                    if (dragged != null && carried(dragged.id) != null) {
                        DeskShell.Win w = dragged;
                        Rect back = wanted == null ? start : wanted;
                        DeskShell.attempt(() -> putDown(w, back));
                    }
                    dragged = null;
                    target = null;
                    layer.invalidate();
                    light(-1);
                    return true;
                default:
                    return true;
            }
        }
    }

    private void showSnaps(DeskShell.Win w) {
        hideSnaps();
        int width = Math.round(164 * dp);
        int left = Math.round(w.bounds.right - 1.5f * button() - width / 2f);
        left = Math.max(0, Math.min(DeskShell.area.right - width, left));
        int top = w.bounds.top + height;
        Snaps made = new Snaps(context, w);
        manager.addView(made, params(new Rect(left, top, left + width, top + Math.round(56 * dp)), 0));
        snaps = made;
    }

    private void hideSnaps() {
        if (snaps == null) return;
        later.removeCallbacksAndMessages(null);
        try { manager.removeViewImmediate(snaps); } catch (RuntimeException e) { /* already gone */ }
        snaps = null;
    }

    /** The places a window can take, shown while the pointer rests on the button for the largest size. */
    private final class Snaps extends View {
        private final String[] sides = {"left", "full", "right"};
        private final DeskShell.Win win;
        private int over = -1;

        Snaps(Context context, DeskShell.Win w) {
            super(context);
            win = w;
        }

        void leaveSoon() {
            later.removeCallbacksAndMessages(null);
            later.postDelayed(() -> { if (over < 0) hideSnaps(); }, 250);
        }

        private int at(MotionEvent e) {
            return e.getX() < 0 || e.getX() >= getWidth() || e.getY() < 0 || e.getY() >= getHeight() ? -1 : (int) (e.getX() * sides.length / getWidth());
        }

        private void over(int which) {
            if (which != over) invalidate();
            over = which;
            if (which < 0) leaveSoon();
        }

        @Override public boolean onHoverEvent(MotionEvent e) {
            // A press ends the hovering as well
            if (e.getActionMasked() != MotionEvent.ACTION_HOVER_EXIT || at(e) < 0) over(at(e));
            return true;
        }

        @Override public boolean onTouchEvent(MotionEvent e) {
            over(at(e));
            if (e.getActionMasked() != MotionEvent.ACTION_UP) return true;
            int which = at(e);
            hideSnaps();
            hover = -1;
            layer.invalidate();
            if (which >= 0) DeskShell.attempt(() -> DeskShell.snap(win, sides[which]));
            return true;
        }

        @Override protected void onDraw(Canvas canvas) {
            RectF card = new RectF(0, 0, getWidth(), getHeight());
            card.inset(2 * dp, 2 * dp);
            paint.setStyle(Paint.Style.FILL);
            paint.setColor(dark ? 0xFF1E1E20 : 0xFFFFFFFF);
            canvas.drawRoundRect(card, 10 * dp, 10 * dp, paint);
            paint.setStyle(Paint.Style.STROKE);
            paint.setStrokeWidth(dp);
            paint.setColor(dark ? 0x33FFFFFF : 0x26000000);
            canvas.drawRoundRect(card, 10 * dp, 10 * dp, paint);
            float cell = getWidth() / (float) sides.length;
            for (int i = 0; i < sides.length; i++) {
                RectF screen = new RectF(cell * i + cell / 2 - 19 * dp, getHeight() / 2f - 13 * dp, cell * i + cell / 2 + 19 * dp, getHeight() / 2f + 13 * dp);
                int ink = i == over ? 0xFF00D84A : dark ? 0xFFB0B0B4 : 0xFF6B6B6F;
                paint.setStyle(Paint.Style.STROKE);
                paint.setStrokeWidth(1.4f * dp);
                paint.setColor(ink);
                canvas.drawRoundRect(screen, 4 * dp, 4 * dp, paint);
                RectF part = new RectF(screen);
                part.inset(3.5f * dp, 3.5f * dp);
                if (i == 0) part.right = screen.centerX();
                if (i == 2) part.left = screen.centerX();
                paint.setStyle(Paint.Style.FILL);
                canvas.drawRoundRect(part, 2 * dp, 2 * dp, paint);
            }
        }
    }

    private static void press(DeskShell.Win w, int which) {
        DeskShell.attempt(() -> {
            if (which == 0) DeskShell.back(w.id);
            else if (which == 1) DeskShell.snap(w, DeskShell.snapped(w) ? "window" : "full");
            else DeskShell.close(w.id);
        });
    }

    private void drag(float x, float y) {
        DeskShell.Win w = dragged;
        if (!moved && Math.hypot(x - downX, y - downY) < 4 * dp) return;
        if (!moved) {
            moved = true;
            Rect old = DeskShell.unsnap(w);
            // It becomes small again under the pointer
            if (old != null) {
                int left = Math.round(downX - old.width() * (downX - start.left) / start.width());
                start = new Rect(left, start.top, left + old.width(), start.top + old.height());
            }
        }
        if (!carriedOnce) {
            carriedOnce = true;
            cover = null;
            DeskShell.attempt(() -> carry(w));
        }
        Rect to = new Rect(start);
        int dx = Math.round(x - downX);
        int dy = Math.round(y - downY);
        int grip = Math.round(80 * dp);
        // Enough of the title has to stay in reach
        dx = Math.max(grip - start.right, Math.min(DeskShell.area.right - grip - start.left, dx));
        dy = Math.max(-start.top, Math.min(DeskShell.area.bottom - height - start.top, dy));
        to.offset(dx, dy);
        String next = edge(x, y);
        if (next == null ? target != null : !next.equals(target)) layer.invalidate();
        target = next;
        wanted = to;
        if (!ticking) layer.postOnAnimation(this::tick);
        ticking = true;
    }

    /** One step for each picture. Android moves a window sooner than it shows what is drawn here, so the frame gets a head start. */
    private void tick() {
        ticking = false;
        DeskShell.Win w = dragged;
        if (w == null || wanted == null || wanted.equals(w.bounds)) return;
        Rect to = wanted;
        Ghost g = carried(w.id);
        if (g != null && g.early != null) {
            // The window is still there; both would be seen
            ticking = true;
            layer.postOnAnimation(this::tick);
            return;
        }
        for (DeskShell.Win one : all) if (one.id == w.id) one.bounds = to;
        w.bounds = to;
        layer.invalidate();
        if (g != null) g.from = g.to = new RectF(to);
        else moves.postDelayed(() -> DeskShell.attempt(() -> DeskShell.shift(w, to)), AHEAD_MS);
    }

    boolean dragging() { return dragged != null && moved; }

    /** Adding a window is the one thing that makes Android put all others in their order again; without it the picture often keeps the old one. */
    void restack() {
        View nothing = new View(context);
        manager.addView(nothing, params(new Rect(0, 0, 1, 1), WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE));
        layer.postDelayed(() -> manager.removeViewImmediate(nothing), 50);
    }

    private String edge(float x, float y) {
        float near = 6 * dp;
        return x <= near ? "left" : x >= DeskShell.area.right - near ? "right" : y <= near ? "full" : null;
    }

    private void drop(float x, float y, long time) {
        if (dragged != null && moved) drag(x, y);
        DeskShell.Win w = dragged;
        dragged = null;
        target = null;
        layer.invalidate();
        if (w == null) return;
        if (moved) {
            String side = edge(x, y);
            Rect last = wanted;
            moves.removeCallbacksAndMessages(null);
            // After a step that may be on its way
            moves.post(() -> later.post(() -> DeskShell.attempt(() -> {
                // Undoing a snap leads back to where the drag began
                if (side != null) w.bounds = new Rect(start);
                if (side != null) DeskShell.snap(w, side, last);
                else {
                    putDown(w, last);
                }
            })));
        } else if (time - tapped < DOUBLE_MS && tappedId == w.id) {
            tapped = 0;
            DeskShell.attempt(() -> DeskShell.snap(w, DeskShell.snapped(w) ? "window" : "full"));
        } else {
            tapped = time;
            tappedId = w.id;
        }
    }
}
