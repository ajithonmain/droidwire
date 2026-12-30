import android.app.ActivityManager;
import android.app.ActivityOptions;
import android.app.TaskStackListener;
import android.content.ComponentName;
import android.content.Context;
import android.content.ContextWrapper;
import android.content.Intent;
import android.content.pm.ActivityInfo;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.content.res.Configuration;
import android.graphics.Bitmap;
import android.graphics.Point;
import android.graphics.Rect;
import android.hardware.display.DisplayManager;
import android.os.Bundle;
import android.hardware.HardwareBuffer;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.util.Base64;
import android.util.DisplayMetrics;
import android.view.Display;
import android.view.SurfaceControl;
import java.io.BufferedReader;
import java.io.File;
import java.io.InputStreamReader;
import java.lang.reflect.Method;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * The window manager of the desktop that Droidwire shows: Android can put apps into free windows, but on a display that is
 * not a real screen most phones offer nothing to start, switch or arrange them. The arguments are the number of the display
 * and, optionally, "plain" to leave out our title bars.
 * Prints "DW|app|package/class|single|name" for everything that can be started, then "DW|ready|", then after every change one
 * "DW|windows|id,package,visible,focused,left,top,right,bottom,title;..." from front to back, names and titles in base64;
 * "single" is 1 for an app that never has a second window. "DW|left|package" tells that an app closed itself while it started,
 * and "DW|failed|reason" that a command did not work, both in base64.
 * Reads one command per line: start, front, back, close, snap, home, theme. Ends when stdin closes.
 * Runs through app_process as the adb shell user, which may manage windows. It is not an app and nothing is installed.
 */
public final class DeskShell {
    static final class Win {
        int id;
        String pkg;
        String title;
        boolean visible;
        boolean focused;
        boolean free;
        Rect bounds;
        Object token;
        /** What the app paints behind everything, 0 when it does not say. */
        int color;
        boolean night;
        /** Still as large as the desktop, about to become a window. */
        boolean pending;
        String top;

        Win copy() {
            Win w = new Win();
            w.id = id;
            w.pkg = pkg;
            w.title = title;
            w.visible = visible;
            w.focused = focused;
            w.free = free;
            w.bounds = new Rect(bounds);
            w.token = token;
            w.color = color;
            w.night = night;
            return w;
        }
    }

    private static final int FREEFORM = 5;
    private static final int STANDARD = 1;
    private static final int CURRENT_USER = -2;
    private static final int LOOK_MS = 100;
    private static final int SETTLE_MS = 4000;
    /** For one that never says it is visible. Another size before the first picture may leave it blank, as with the Play Store. */
    private static final int DRAWN_MS = 1500;
    private static Object manager;
    private static int display;
    private static Handler handler;
    private static TitleBars bars;
    /** Where windows may be: the display without the strip for the taskbar. */
    static Rect area;
    /** The lower edge of the display. */
    static int bottom;
    static float dp;
    private static String told;
    private static long changed;
    private static int opened;
    /** A window has the size of the whole desktop and is about to get its own. */
    private static boolean settling;
    private static boolean unable;
    /** When each window was first seen. */
    private static final Map<Integer, Long> known = new HashMap<>();
    /** Minimised ones. Android has no such thing here: there is no home screen they could be behind. */
    private static final Set<Integer> away = new HashSet<>();
    /** The screen of its app that each window shows. */
    private static final Map<Integer, String> tops = new HashMap<>();
    /** New windows that were put where their app was opened. */
    private static final Set<Integer> aligned = new HashSet<>();
    /** The size before a window was put on a half or on the whole desktop. */
    private static final Map<Integer, Rect> before = new HashMap<>();

    public static void main(String[] args) throws Exception {
        new File(System.getenv("CLASSPATH")).delete();
        display = Integer.parseInt(args[0]);
        Looper.prepareMainLooper();
        Class<?> thread = Class.forName("android.app.ActivityThread");
        Object main = thread.getMethod("systemMain").invoke(null);
        Context context = (Context) thread.getMethod("getSystemContext").invoke(main);
        Context shell = new ShellContext(context);
        try {
            // Android wants a sample of what reads the wallpaper, and takes it only from real apps. None for this process, please
            Object none = Class.forName("com.android.internal.app.MessageSamplingConfig").getConstructor(int.class, int.class, long.class).newInstance(-1, 0, Long.MAX_VALUE);
            java.lang.reflect.Field config = Class.forName("android.app.AppOpsManager").getDeclaredField("sConfig");
            config.setAccessible(true);
            config.set(null, none);
        } catch (Throwable e) {
            System.err.println(e);
        }
        PackageManager pm = context.getPackageManager();
        manager = Class.forName("android.app.ActivityTaskManager").getMethod("getService").invoke(null);
        handler = new Handler(Looper.getMainLooper());
        Display screen = context.getSystemService(DisplayManager.class).getDisplay(display);
        Point size = new Point();
        screen.getRealSize(size);
        DisplayMetrics metrics = new DisplayMetrics();
        screen.getRealMetrics(metrics);
        dp = metrics.density;
        bottom = size.y;
        area = new Rect(0, 0, size.x, size.y - Math.round(48 * dp));
        for (ResolveInfo r : pm.queryIntentActivities(launcher(), 0)) {
            // Android always leads these to the window they have
            boolean single = r.activityInfo.launchMode == ActivityInfo.LAUNCH_SINGLE_TASK || r.activityInfo.launchMode == ActivityInfo.LAUNCH_SINGLE_INSTANCE;
            say("app", r.activityInfo.packageName + "/" + r.activityInfo.name + "|" + (single ? 1 : 0) + "|" + encode(String.valueOf(r.loadLabel(pm))));
        }
        try {
            Backdrop.show(shell, screen, size);
        } catch (Throwable e) {
            // Black does no harm
            System.err.println(e);
        }
        // "plain": drawing ended the program last time, so the phone's own window buttons stay in view
        if (args.length < 2) {
            try {
                bars = new TitleBars(context, screen);
            } catch (Throwable e) {
                System.err.println(e);
            }
        }
        try {
            manager.getClass().getMethod("registerTaskStackListener", Class.forName("android.app.ITaskStackListener")).invoke(manager, new Called());
        } catch (Throwable e) {
            // Then a minimised window that another app calls stays away until it is chosen
            System.err.println(e);
        }
        say("ready", "");
        look();
        Thread reader = new Thread(DeskShell::read);
        reader.start();
        Looper.loop();
    }

    /** An app was started that already has a window: by a link in another app, or by a notification. */
    private static final class Called extends TaskStackListener {
        @Override public void onActivityRestartAttempt(ActivityManager.RunningTaskInfo task, boolean homeTaskVisible, boolean clearedTask, boolean wasVisible) {
            int id = task.taskId;
            handler.post(() -> { if (away.contains(id)) attempt(() -> front(id)); });
        }
    }

    private static final class ShellContext extends ContextWrapper {
        ShellContext(Context base) { super(base); }
        @Override public String getPackageName() { return "com.android.shell"; }
        @Override public String getOpPackageName() { return "com.android.shell"; }
        @Override public Context getApplicationContext() { return this; }
    }

    private static void read() {
        try (BufferedReader in = new BufferedReader(new InputStreamReader(System.in, "US-ASCII"))) {
            for (String line; (line = in.readLine()) != null; ) {
                String[] command = line.trim().split(" ");
                handler.post(() -> attempt(() -> obey(command)));
            }
        } catch (Exception e) {
            e.printStackTrace();
        }
        System.exit(0);
    }

    interface Work { void run() throws Exception; }

    /** For everything the user asked for: one failure must not end the desktop. */
    static void attempt(Work work) {
        try {
            work.run();
        } catch (Throwable e) {
            say("failed", encode(String.valueOf(e.getCause() == null ? e : e.getCause())));
        }
    }

    private static Intent launcher() {
        return new Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER);
    }

    private static void obey(String[] c) throws Exception {
        switch (c[0]) {
            case "start": open(ComponentName.unflattenFromString(c[1]), c[2].equals("new")); break;
            case "front": front(Integer.parseInt(c[1])); break;
            case "back": back(Integer.parseInt(c[1])); break;
            case "close": close(Integer.parseInt(c[1])); break;
            case "snap": settle(Integer.parseInt(c[1])); snap(find(Integer.parseInt(c[1])), c[2]); break;
            case "home": for (Win w : windows()) if (w.visible) back(w.id); break;
            case "theme": if (bars != null) bars.dark(c[1].equals("dark")); break;
            default: throw new IllegalArgumentException(c[0]);
        }
    }

    // --- places ------------------------------------------------------------------------

    /** As large as on a phone, because that is what apps are drawn for. Each a little further, so every title can be reached. */
    private static Rect next() {
        int step = Math.round(32 * dp) * (opened++ % 6);
        int w = Math.min(Math.round(420 * dp), area.width() * 3 / 4);
        int h = Math.min(Math.round(760 * dp), area.height() * 9 / 10);
        int x = area.width() / 8 + step;
        int y = Math.min(Math.round(16 * dp) + step / 2, area.height() - h);
        return new Rect(x, y, x + w, y + h);
    }

    static Rect side(String side) {
        int half = area.width() / 2;
        switch (side) {
            case "left": return new Rect(0, 0, half, area.bottom);
            case "right": return new Rect(half, 0, area.right, area.bottom);
            case "full": return new Rect(area);
            default: return null;
        }
    }

    /** "window" gives back the size from before. */
    static void snap(Win w, String side) throws Exception {
        snap(w, side, w.bounds);
    }

    /** "from" is where the window is seen now, which after a drag is not the place it belongs to. */
    static void snap(Win w, String side, Rect from) throws Exception {
        Bitmap shot = w.visible ? picture(w.id) : null;
        settle(w.id);
        Rect to = side(side);
        if (to == null) {
            Rect old = before.remove(w.id);
            to = old == null ? next() : old;
        } else if (!before.containsKey(w.id)) {
            before.put(w.id, w.free ? new Rect(w.bounds) : next());
        }
        Rect goal = to;
        if (bars == null || !w.visible || away.contains(w.id)) {
            place(w, goal);
            raise(w.id);
            return;
        }
        raise(w.id);
        bars.resize(w, from, goal, () -> place(w, goal), shot);
    }

    static boolean snapped(Win w) {
        return before.containsKey(w.id);
    }

    /** The size a snapped window had; it is a free one again from now on. */
    static Rect unsnap(Win w) {
        return before.remove(w.id);
    }

    static void place(Win w, Rect bounds) throws Exception {
        change(w, (what, token) -> {
            // One that fills the screen has to become a window first
            if (!w.free) what.getClass().getMethod("setWindowingMode", token.getClass(), int.class).invoke(what, token, FREEFORM);
            what.getClass().getMethod("setBounds", token.getClass(), Rect.class).invoke(what, token, bounds);
        });
        w.free = true;
        w.bounds = new Rect(bounds);
    }

    /** Only tells Android the new place of a free window, for every step of a drag. */
    static void shift(Win w, Rect bounds) throws Exception {
        change(w, (what, token) -> what.getClass().getMethod("setBounds", token.getClass(), Rect.class).invoke(what, token, bounds));
    }

    // --- what windows can do -----------------------------------------------------------

    /** Android gives the start to the app in front instead of opening a window when it is the same one, so that one steps back. */
    private static void open(ComponentName app, boolean another) throws Exception {
        List<Win> all = windows();
        if (!another) for (Win w : all) if (w.pkg.equals(app.getPackageName())) { front(w.id); return; }
        Win top = another && !all.isEmpty() && all.get(0).pkg.equals(app.getPackageName()) ? all.get(0) : null;
        Rect at = next();
        Work begin = () -> {
            try {
                start(app, another, at);
            } catch (Exception e) {
                if (bars != null) handler.post(() -> bars.arrived(app.getPackageName(), Long.MAX_VALUE));
                throw e;
            } finally {
                if (top != null) handler.postDelayed(() -> attempt(() -> {
                    List<Win> after = windows();
                    raise(top.id);
                    if (!after.isEmpty() && after.get(0).id != top.id) raise(after.get(0).id);
                }), 400);
            }
        };
        if (top != null) {
            hide(top, true);
            away.add(top.id);
        }
        if (bars == null) begin.run();
        else bars.opening(app.getPackageName(), at, begin);
    }

    private static void start(ComponentName app, boolean another, Rect at) throws Exception {
        Intent intent = launcher().setComponent(app).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        if (another) intent.addFlags(Intent.FLAG_ACTIVITY_MULTIPLE_TASK);
        ActivityOptions options = ActivityOptions.makeBasic().setLaunchDisplayId(display);
        options.setLaunchBounds(at);
        // Android slides a new window in over a plain colour that covers the whole desktop
        intent.addFlags(Intent.FLAG_ACTIVITY_NO_ANIMATION);
        ActivityOptions.class.getMethod("setLaunchWindowingMode", int.class).invoke(options, FREEFORM);
        Method m = method("startActivityAsUser");
        List<Class<?>> types = Arrays.asList(m.getParameterTypes());
        Object[] args = blanks(m);
        args[types.indexOf(String.class)] = "com.android.shell";
        args[types.indexOf(Intent.class)] = intent;
        args[types.lastIndexOf(Bundle.class)] = options.toBundle();
        args[types.lastIndexOf(int.class)] = CURRENT_USER;
        int code = (Integer) m.invoke(manager, args);
        // 0 to 3: started, or an existing window came to the front
        if (code < 0 || code > 99) throw new IllegalStateException("start " + code);
        // Some leave at once when they are not on the phone's own screen, the camera for one
        handler.postDelayed(() -> attempt(() -> {
            for (Win w : windows()) if (w.pkg.equals(app.getPackageName())) return;
            if (bars != null) bars.arrived(app.getPackageName(), Long.MAX_VALUE);
            say("left", encode(app.getPackageName()));
        }), 2500);
    }

    /** A minimised one comes up from the taskbar. */
    static void front(int task) throws Exception {
        settle(task);
        if (bars == null || !away.contains(task)) { raise(task); return; }
        bars.returning(find(task), () -> raise(task), picture(task));
    }

    private static void raise(int task) throws Exception {
        if (away.remove(task)) hide(find(task), false);
        Method m = method("moveTaskToFront");
        List<Class<?>> types = Arrays.asList(m.getParameterTypes());
        Object[] args = blanks(m);
        args[types.indexOf(String.class)] = "com.android.shell";
        args[types.indexOf(int.class)] = task;
        m.invoke(manager, args);
        if (bars != null) bars.restack();
    }

    static void close(int task) throws Exception {
        // Hidden first: otherwise Android plays a closing scene over a plain colour that covers the whole desktop
        leave(task, false, () -> handler.postDelayed(() -> attempt(() -> method("removeTask").invoke(manager, task)), 60));
    }

    /** Still running, no longer seen. */
    static void back(int task) throws Exception {
        leave(task, true, () -> { });
    }

    /** What this window was about to do happens now, so that the next command finds it as it is. */
    private static void settle(int task) {
        if (bars != null) bars.settle(task);
    }

    private static void leave(int task, boolean down, Work then) throws Exception {
        settle(task);
        Win w = find(task);
        Work gone = () -> {
            hide(w, true);
            away.add(task);
            then.run();
        };
        if (bars == null || !w.visible) gone.run();
        else bars.leaving(w, down, gone, picture(task));
    }

    /** All windows of the desktop as they are now, without the wallpaper. Null when this version of Android has another way for it. */
    static Bitmap desktop() {
        try {
            Object windows = Class.forName("android.view.WindowManagerGlobal").getMethod("getWindowManagerService").invoke(null);
            SurfaceControl mirror = SurfaceControl.class.getConstructor().newInstance();
            if (!(Boolean) windows.getClass().getMethod("mirrorDisplay", int.class, SurfaceControl.class).invoke(windows, display, mirror)) return null;
            try {
                // It starts out hidden and empty; the phone fills it with its next picture
                new SurfaceControl.Transaction().setVisibility(mirror, true).apply();
                SystemClock.sleep(24);
                Class<?> kind = Class.forName("android.view.SurfaceControl$LayerCaptureArgs$Builder");
                Object builder = kind.getConstructor(SurfaceControl.class).newInstance(mirror);
                kind.getMethod("setSourceCrop", Rect.class).invoke(builder, new Rect(0, 0, area.right, bottom));
                Object args = kind.getMethod("build").invoke(builder);
                Object shot = SurfaceControl.class.getMethod("captureLayers", args.getClass()).invoke(null, args);
                return shot == null ? null : (Bitmap) shot.getClass().getMethod("asBitmap").invoke(shot);
            } finally {
                new SurfaceControl.Transaction().reparent(mirror, null).apply();
                mirror.release();
            }
        } catch (ReflectiveOperationException | RuntimeException | LinkageError e) {
            if (!unable) System.err.println(e.getCause() == null ? e : e.getCause());
            unable = true;
            return null;
        }
    }

    /** What a window shows now, or showed when it was hidden. It stays in this process. Null when the phone does not hand it out. */
    static Bitmap picture(int task) {
        if (bars == null) return null;
        Bitmap held = bars.held(task);
        if (held != null) return held;
        for (String name : new String[] {away.contains(task) ? "getTaskSnapshot" : "takeTaskSnapshot", "getTaskSnapshot"}) {
            try {
                Method m = method(name);
                Object[] args = blanks(m);
                args[0] = task;
                Object shot = m.invoke(manager, args);
                if (shot == null) continue;
                HardwareBuffer buffer = (HardwareBuffer) shot.getClass().getMethod("getHardwareBuffer").invoke(shot);
                android.graphics.ColorSpace space = (android.graphics.ColorSpace) shot.getClass().getMethod("getColorSpace").invoke(shot);
                if (buffer != null) return Bitmap.wrapHardwareBuffer(buffer, space);
            } catch (ReflectiveOperationException | RuntimeException e) {
                // Another version of Android; the next way, or none
            }
        }
        return null;
    }

    private static void hide(Win w, boolean on) throws Exception {
        change(w, (what, token) -> {
            what.getClass().getMethod("setHidden", token.getClass(), boolean.class).invoke(what, token, on);
            what.getClass().getMethod("reorder", token.getClass(), boolean.class).invoke(what, token, !on);
        });
    }

    private interface Change { void on(Object transaction, Object token) throws Exception; }

    private static void change(Win w, Change change) throws Exception {
        Object transaction = Class.forName("android.window.WindowContainerTransaction").getConstructor().newInstance();
        change.on(transaction, w.token);
        Object organizer = Class.forName("android.window.WindowOrganizer").getConstructor().newInstance();
        organizer.getClass().getMethod("applyTransaction", transaction.getClass()).invoke(organizer, transaction);
    }

    private static Win find(int task) throws Exception {
        for (Win w : windows()) if (w.id == task) return w;
        throw new IllegalStateException("window is gone");
    }

    // --- looking -----------------------------------------------------------------------

    /** The apps, from front to back, without the home screen. */
    static List<Win> windows() throws Exception {
        Method m = method("getTasks");
        Object[] args = blanks(m);
        args[0] = 100;
        // Newer versions take a display as well
        Class<?>[] types = m.getParameterTypes();
        if (types.length > 1 && types[types.length - 1] == int.class) args[types.length - 1] = display;
        List<Win> all = new ArrayList<>();
        for (Object o : (List<?>) m.invoke(manager, args)) {
            ActivityManager.RunningTaskInfo t = (ActivityManager.RunningTaskInfo) o;
            if (t.getClass().getField("displayId").getInt(t) != display || t.baseActivity == null) continue;
            Configuration c = (Configuration) t.getClass().getField("configuration").get(t);
            Object setup = Configuration.class.getField("windowConfiguration").get(c);
            if ((Integer) setup.getClass().getMethod("getActivityType").invoke(setup) != STANDARD) continue;
            Win w = new Win();
            w.id = t.taskId;
            w.pkg = t.baseActivity.getPackageName();
            CharSequence title = t.taskDescription == null ? null : t.taskDescription.getLabel();
            w.top = t.topActivity == null ? "" : t.topActivity.getClassName();
            w.title = title == null ? "" : title.toString();
            w.visible = flag(t, "isVisible", true);
            w.focused = w.visible && flag(t, "isFocused", false);
            w.free = (Integer) setup.getClass().getMethod("getWindowingMode").invoke(setup) == FREEFORM;
            w.bounds = new Rect((Rect) setup.getClass().getMethod("getBounds").invoke(setup));
            w.token = t.getClass().getField("token").get(t);
            w.color = color(t.taskDescription);
            // Many say black until they have loaded their own colours
            Long since = known.get(w.id);
            if (w.color == 0xFF000000 && (since == null || SystemClock.uptimeMillis() - since < 2000)) w.color = 0;
            w.night = (c.uiMode & Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES;
            all.add(w);
        }
        // These come in the order of their last use, which is not what lies on top
        List<Integer> order = new ArrayList<>();
        try {
            for (Object o : (List<?>) method("getAllRootTaskInfosOnDisplay").invoke(manager, display)) order.add(o.getClass().getField("taskId").getInt(o));
        } catch (ReflectiveOperationException e) {
            // Named differently before Android 12; the last use is close enough
        }
        all.sort(Comparator.comparingInt(w -> order.contains(w.id) ? order.indexOf(w.id) : order.size()));
        return all;
    }

    private static void look() {
        if (bars != null && bars.dragging()) {
            // Every question to Android would make the drag stutter
            handler.postDelayed(DeskShell::look, LOOK_MS);
            return;
        }
        try {
            List<Win> all = windows();
            Set<Integer> ids = new HashSet<>();
            settling = false;
            for (Win w : all) {
                ids.add(w.id);
                long now = SystemClock.uptimeMillis();
                if (!known.containsKey(w.id)) known.put(w.id, now);
                // Opened by another app, or it asks for the whole screen while it starts. What fills the screen later was made to
                boolean large = now - known.get(w.id) < SETTLE_MS && !snapped(w) && (!w.free || w.bounds.contains(area));
                w.pending = large;
                String top = tops.put(w.id, String.valueOf(w.top));
                if (top != null && !top.equals(w.top) && bars != null) bars.turned(w.pkg);
                if (large) settling = true;
                if (large && (!w.free || w.visible || now - known.get(w.id) > DRAWN_MS)) {
                    Rect at = bars == null ? null : bars.place(w.pkg);
                    attempt(() -> place(w, at == null ? next() : at));
                    if (bars != null) bars.placed(w.pkg);
                } else if (!large && w.visible && bars != null && bars.opened(w.pkg, known.get(w.id))) {
                    // Android remembers where an app was last and puts it there, even half outside
                    Rect at = bars.place(w.pkg);
                    if (aligned.add(w.id) && at != null && !at.equals(w.bounds) && !snapped(w)) {
                        attempt(() -> place(w, at));
                        bars.placed(w.pkg);
                    } else bars.arrived(w.pkg, known.get(w.id));
                }
            }
            if (bars != null) bars.cover(settling);
            known.keySet().retainAll(ids);
            away.retainAll(ids);
            aligned.retainAll(ids);
            tops.keySet().retainAll(ids);
            before.keySet().retainAll(ids);
            show(all);
        } catch (Throwable e) {
            say("failed", encode(String.valueOf(e.getCause() == null ? e : e.getCause())));
            System.exit(1);
        }
        // While a window is being resized its title has to keep up
        handler.postDelayed(DeskShell::look, settling || bars != null && bars.waiting() || SystemClock.uptimeMillis() - changed < 400 ? 16 : LOOK_MS);
    }

    static void show(List<Win> all) {
        try {
            if (bars != null) bars.show(all);
        } catch (RuntimeException e) {
            // The windows matter more than their titles
            e.printStackTrace();
            bars.remove();
            bars = null;
        }
        StringBuilder text = new StringBuilder();
        for (Win w : all) {
            Rect b = w.bounds;
            text.append(w.id).append(',').append(w.pkg).append(',').append(w.visible ? 1 : 0).append(',').append(w.focused ? 1 : 0).append(',')
                .append(b.left).append(',').append(b.top).append(',').append(b.right).append(',').append(b.bottom).append(',')
                .append(encode(w.title)).append(';');
        }
        String now = text.toString();
        if (!now.equals(told)) {
            say("windows", now);
            changed = SystemClock.uptimeMillis();
        }
        told = now;
    }

    private static int color(Object description) {
        try {
            int c = (Integer) description.getClass().getMethod("getBackgroundColor").invoke(description);
            return c >>> 24 == 0xFF ? c : 0;
        } catch (ReflectiveOperationException | RuntimeException e) {
            return 0;
        }
    }

    /** Not every Android version has these. */
    private static boolean flag(Object t, String name, boolean unknown) {
        try {
            return t.getClass().getField(name).getBoolean(t);
        } catch (ReflectiveOperationException e) {
            return unknown;
        }
    }

    private static Method method(String name) throws NoSuchMethodException {
        for (Method m : manager.getClass().getMethods()) if (m.getName().equals(name)) return m;
        throw new NoSuchMethodException(name);
    }

    private static Object[] blanks(Method m) {
        Class<?>[] types = m.getParameterTypes();
        Object[] args = new Object[types.length];
        for (int i = 0; i < types.length; i++) args[i] = types[i] == int.class ? (Object) 0 : types[i] == boolean.class ? (Object) false : null;
        return args;
    }

    private static String encode(String s) {
        return Base64.encodeToString(s.getBytes(java.nio.charset.StandardCharsets.UTF_8), Base64.NO_WRAP);
    }

    private static synchronized void say(String kind, String text) {
        System.out.println("DW|" + kind + "|" + text);
        System.out.flush();
    }
}
