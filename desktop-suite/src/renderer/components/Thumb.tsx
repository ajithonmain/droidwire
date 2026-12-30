import { useEffect, useRef, useState } from 'react'
import type { DeviceContext, FileNode } from '@droidwire/shared'
import { cachedThumb, hasPicture, requestThumb, turnCss, type Thumb as Picture } from '../lib/thumbs'
import { Icon } from '../lib/icons'

/** A small square picture, fetched once it comes into view. */
export function Thumb({ file, context }: { file: FileNode; context: DeviceContext }) {
  const ref = useRef<HTMLSpanElement>(null)
  const [pic, setPic] = useState<Picture | null | undefined>(() => cachedThumb(file, context))
  const wanted = pic === undefined && hasPicture(file)
  useEffect(() => {
    const el = ref.current
    if (!wanted || !el) return
    let cancel = (): void => {}
    const seen = new IntersectionObserver(([entry]) => {
      cancel()
      if (entry.isIntersecting) cancel = requestThumb(file, context, setPic)
    }, { rootMargin: '150px' })
    seen.observe(el)
    return () => { seen.disconnect(); cancel() }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wanted, file.path, context.serial])
  if (pic) return <img src={pic.src} alt="" draggable={false} style={{ transform: turnCss(pic.turn) }} />
  return <span ref={ref} className="no"><Icon name={file.mimeType?.startsWith('video/') ? 'play' : hasPicture(file) ? 'photos' : 'doc'} size={18} /></span>
}
