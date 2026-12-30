import type { AppFace } from '@droidwire/shared'

const HUES = [212, 18, 344, 140, 246, 42, 178, 285]
const hue = (pkg: string): number => HUES[[...pkg].reduce((n, c) => (n * 31 + c.charCodeAt(0)) >>> 0, 7) % HUES.length]

/** The app's own icon as the phone draws it; a letter until it arrives or when the phone has none. */
export function AppIcon({ pkg, name, face, size }: { pkg: string; name: string; face: AppFace | undefined; size: number }) {
  if (face) return <img className="app-icon" src={face.icon} alt="" width={size} height={size} draggable={false} />
  return <div className="app-icon tile" aria-hidden="true" style={{ width: size, height: size, fontSize: size * 0.4, borderRadius: size * 0.24, background: `linear-gradient(160deg, hsl(${hue(pkg)} 45% 52%), hsl(${hue(pkg)} 50% 36%))` }}>{name.charAt(0)}</div>
}
