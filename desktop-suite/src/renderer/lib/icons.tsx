const PATHS = {
  doc: 'M6 3h8l4 4v14H6zM14 3v4h4',
  overview: 'M8 3h8a1.5 1.5 0 011.5 1.500v15A1.5 1.5 0 0116 21H8a1.5 1.5 0 01-1.5-1.500v-15A1.5 1.5 0 018 3zM11 18h2',
  files: 'M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2z',
  photos: 'M4 5h16v14H4zM4 16l5-5 4 4 2-2 5 5M15.5 9.500h.01',
  apps: 'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z',
  mirror: 'M3 5h18v11H3zM8 20h8M12 16v4',
  desktop: 'M3 4h18v13H3zM8 21h8M12 17v4M6 7h7v6H6zM15 9h3M15 12h3',
  snapl: 'M4 5h16v14H4zM12 5v14M6.500 9h3M6.500 12h3M6.500 15h3',
  snapr: 'M4 5h16v14H4zM12 5v14M14.500 9h3M14.500 12h3M14.500 15h3',
  snapf: 'M4 5h16v14H4zM7 9h10M7 12h10M7 15h10',
  snapw: 'M4 5h16v14H4zM8 8.500h8v7H8z',
  storage: 'M4 6h16v5H4zM4 13h16v5H4zM7 8.500h.01M7 15.500h.01',
  phone: 'M6 3h3l2 5-2.5 1.500a11 11 0 006 6L16 13l5 2v3a3 3 0 01-3 3A15 15 0 013 6a3 3 0 013-3z',
  gear: 'M4 7h9M17 7h3M4 17h3M11 17h9M15 5v4M9 15v4',
  search: 'M11 18a7 7 0 100-14 7 7 0 000 14zM16 16l5 5',
  down: 'M12 4v11M7 11l5 5 5-5M5 20h14',
  up: 'M12 20V8M7 12l5-5 5 5M5 4h14',
  play: 'M8 5l11 7-11 7z',
  pause: 'M9 5v14M15 5v14',
  next: 'M6 5l9 7-9 7zM18 5v14',
  prev: 'M18 5l-9 7 9 7zM6 5v14',
  x: 'M6 6l12 12M18 6L6 18',
  check: 'M5 12l5 5 9-10',
  chev: 'M9 6l6 6-6 6',
  trash: 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13',
  circle: 'M12 18a6 6 0 100-12 6 6 0 000 12z',
  wake: 'M12 3v9M7 6.500a8 8 0 1010 0',
  volup: 'M4 9h4l5-4v14l-5-4H4zM17 9v6M14.5 12h5',
  voldn: 'M4 9h4l5-4v14l-5-4H4zM15 12h5',
  cam: 'M4 7h4l1.5-2h5L16 7h4v12H4zM12 16a3.5 3.5 0 100-7 3.5 3.5 0 000 7z',
  clip: 'M8 5H6v16h12V5h-2M9 3h6v4H9zM9 12h6M9 16h4',
  bell: 'M6 16v-5a6 6 0 0112 0v5l2 2H4zM10 21h4',
  cloudd: 'M7 16a4 4 0 010-8 6 6 0 0111-1 4.5 4.5 0 010 9M12 11v9M9 17l3 3 3-3',
  eject: 'M12 5l7 9H5zM5 18h14',
  eye: 'M2 12s3.5-6.5 10-6.5S22 12 22 12s-3.5 6.5-10 6.5S2 12 2 12zM12 15a3 3 0 100-6 3 3 0 000 6z',
  back: 'M15 6l-6 6 6 6',
  mute: 'M4 9h4l5-4v14l-5-4H4zM16 9.5l5 5M21 9.5l-5 5',
} as const

export type IconName = keyof typeof PATHS

export function Icon({ name, size = 16 }: { name: IconName; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={PATHS[name]} />
    </svg>
  )
}
