import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { IoAddOutline, IoCloseOutline, IoContractOutline, IoRemoveOutline } from 'react-icons/io5'

const MIN_ZOOM = 1
const MAX_ZOOM = 5
const FIT_VIEW = { zoom: 1, x: 0, y: 0 }

export default function CameraImageViewer({ src, name, onClose }) {
  const dialog = useRef(null)
  const stage = useRef(null)
  const image = useRef(null)
  const pointers = useRef(new Map())
  const [view, setView] = useState(FIT_VIEW)

  const constrain = useCallback((next) => {
    if (!stage.current || !image.current?.naturalWidth) return next
    const { width, height } = stage.current.getBoundingClientRect()
    const fit = Math.min(width / image.current.naturalWidth, height / image.current.naturalHeight)
    const maxX = Math.max(0, (image.current.naturalWidth * fit * next.zoom - width) / 2)
    const maxY = Math.max(0, (image.current.naturalHeight * fit * next.zoom - height) / 2)
    const x = Math.min(maxX, Math.max(-maxX, next.x))
    const y = Math.min(maxY, Math.max(-maxY, next.y))
    return x === next.x && y === next.y ? next : { ...next, x, y }
  }, [])

  const zoomBy = (factor, point) => {
    const rect = stage.current.getBoundingClientRect()
    const anchorX = point ? point.x - rect.left - rect.width / 2 : 0
    const anchorY = point ? point.y - rect.top - rect.height / 2 : 0
    setView((previous) => {
      const zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, previous.zoom * factor))
      if (zoom === MIN_ZOOM) return FIT_VIEW
      const ratio = zoom / previous.zoom
      return constrain({ zoom, x: anchorX - (anchorX - previous.x) * ratio, y: anchorY - (anchorY - previous.y) * ratio })
    })
  }

  useEffect(() => {
    const previousFocus = document.activeElement
    const appRoot = document.getElementById('root')
    const wasInert = appRoot?.inert
    if (appRoot) appRoot.inert = true
    dialog.current.focus()
    const observer = new ResizeObserver(() => setView(constrain))
    observer.observe(stage.current)
    return () => {
      observer.disconnect()
      if (appRoot) appRoot.inert = wasInert
      previousFocus?.focus()
    }
  }, [constrain])

  const handleKeyDown = (event) => {
    if (event.key === 'Escape') { event.preventDefault(); onClose() }
    if (event.key === '+' || event.key === '=') { event.preventDefault(); zoomBy(1.25) }
    if (event.key === '-') { event.preventDefault(); zoomBy(1 / 1.25) }
    if (event.key === '0') { event.preventDefault(); setView(FIT_VIEW) }
    if (event.key === 'Tab') {
      const buttons = Array.from(dialog.current.querySelectorAll('button:not(:disabled)'))
      const first = buttons[0]
      const last = buttons[buttons.length - 1]
      if (event.shiftKey && (document.activeElement === first || document.activeElement === dialog.current)) {
        event.preventDefault(); last.focus()
      } else if (!event.shiftKey && (document.activeElement === last || document.activeElement === dialog.current)) {
        event.preventDefault(); first.focus()
      }
    }
  }

  const handlePointerMove = (event) => {
    if (!pointers.current.has(event.pointerId)) return
    const previousPoints = [...pointers.current.values()]
    const previous = pointers.current.get(event.pointerId)
    const next = { x: event.clientX, y: event.clientY }
    pointers.current.set(event.pointerId, next)
    const nextPoints = [...pointers.current.values()]
    if (nextPoints.length === 2) {
      const distance = (points) => Math.hypot(points[0].x - points[1].x, points[0].y - points[1].y)
      const before = distance(previousPoints)
      if (before) zoomBy(distance(nextPoints) / before, { x: (nextPoints[0].x + nextPoints[1].x) / 2, y: (nextPoints[0].y + nextPoints[1].y) / 2 })
    } else if (nextPoints.length === 1) {
      setView((current) => constrain({ ...current, x: current.x + next.x - previous.x, y: current.y + next.y - previous.y }))
    }
  }

  const releasePointer = (event) => {
    pointers.current.delete(event.pointerId)
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId)
  }

  return createPortal(
    <div className="image-lightbox" role="dialog" aria-modal="true" aria-label={`${name} image viewer`} tabIndex={-1} ref={dialog} onKeyDown={handleKeyDown}>
      <header className="image-viewer-header">
        <strong>{name}</strong>
        <button className="lightbox-close" onClick={onClose} aria-label="Close image viewer"><IoCloseOutline aria-hidden="true" /></button>
      </header>
      <div className={`image-viewer-stage ${view.zoom > 1 ? 'image-viewer-zoomed' : ''}`} ref={stage}
        onWheel={(event) => zoomBy(event.deltaY < 0 ? 1.15 : 1 / 1.15, { x: event.clientX, y: event.clientY })}
        onDoubleClick={(event) => view.zoom > 1 ? setView(FIT_VIEW) : zoomBy(2, { x: event.clientX, y: event.clientY })}
        onPointerDown={(event) => {
          if (event.button !== 0 || pointers.current.size >= 2) return
          pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY })
          event.currentTarget.setPointerCapture(event.pointerId)
        }}
        onPointerMove={handlePointerMove} onPointerUp={releasePointer} onPointerCancel={releasePointer}
        onLostPointerCapture={(event) => pointers.current.delete(event.pointerId)}>
        <img ref={image} src={src} alt={name} draggable={false} onLoad={() => setView(constrain)}
          style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.zoom})` }} />
      </div>
      <footer className="image-viewer-footer">
        <span>Scroll or pinch to zoom · Drag to move</span>
        <div className="image-zoom-controls" role="group" aria-label="Image zoom controls">
          <button onClick={() => zoomBy(1 / 1.25)} disabled={view.zoom <= MIN_ZOOM} aria-label="Zoom out image"><IoRemoveOutline aria-hidden="true" /></button>
          <output aria-label="Image zoom">{Math.round(view.zoom * 100)}%</output>
          <button onClick={() => zoomBy(1.25)} disabled={view.zoom >= MAX_ZOOM} aria-label="Zoom in image"><IoAddOutline aria-hidden="true" /></button>
          <button onClick={() => setView(FIT_VIEW)} aria-label="Fit image to screen" title="Fit image to screen"><IoContractOutline aria-hidden="true" /></button>
        </div>
      </footer>
    </div>, document.body,
  )
}
