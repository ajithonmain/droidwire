package android.app;

/** Part of every Android, but left out of the SDK. Only for compiling: build.sh keeps it out of the jar, and the phone uses its own. */
public abstract class TaskStackListener {
    public void onActivityRestartAttempt(ActivityManager.RunningTaskInfo task, boolean homeTaskVisible, boolean clearedTask, boolean wasVisible) {}
}
