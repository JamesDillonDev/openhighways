import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { MapContainer, TileLayer, Popup, ZoomControl, useMap } from 'react-leaflet'
import L from 'leaflet'
import { IoCameraOutline, IoCloseOutline, IoHourglassOutline, IoRefresh, IoOptionsOutline, IoMapOutline } from 'react-icons/io5'
import { locate } from 'leaflet.locatecontrol'
import 'leaflet/dist/leaflet.css'
import 'leaflet.locatecontrol/dist/L.Control.Locate.min.css'
import './App.css'
import CameraImageViewer from './CameraImageViewer.jsx'
import { cameraPath, compareRoads, inRoute, parseRoute, regionPath, roadPath } from './routes.js'

const UK_CENTER = [54.5, -3]
const POLL_INTERVAL_MS = 30000
const IMAGE_REFRESH_MS = 1000

const APP_VERSION = 'v1.7.1'
const REPO_URL = 'https://github.com/JamesDillonDev/openhighways'

// Friendlier labels for known sources - falls back to the raw name for any
// source the frontend doesn't recognise yet.
const SOURCE_LABELS = {
  national_highways: 'National Highways',
  tfl: 'Transport for London',
  traffic_scotland: 'Traffic Scotland',
  traffic_wales: 'Traffic Wales',
  northern_ireland: 'Traffic Watch NI',
  essex: 'Essex Highways',
}

// Region names used for browsing cameras, listed in display order.
// Provider filters use SOURCE_LABELS so the marker source is explicit.
const REGION_LABELS = {
  national_highways: 'England',
  traffic_scotland: 'Scotland',
  tfl: 'London',
  traffic_wales: 'Wales',
  northern_ireland: 'Northern Ireland',
  essex: 'Essex',
}

const REGION_ORDER = Object.keys(REGION_LABELS)

function regionRank(source) {
  const index = REGION_ORDER.indexOf(source)
  return index === -1 ? REGION_ORDER.length : index
}

// Each provider sets its own terms for reuse, and several specify the exact
// wording - TfL's three statements in particular are quoted verbatim from
// its Transport Data Service terms. Keep an entry here whenever a source is
// added, and take its wording from that source's own terms rather than
// paraphrasing it.
const SOURCE_CREDITS = [
  {
    source: 'national_highways',
    href: 'https://nationalhighways.co.uk/travel-updates/traffic-cameracctv-services/crown-copyright-notice/',
    lines: [
      'Images from National Highways\u2019 traffic management cameras.',
      '\u00a9 Crown copyright.',
    ],
  },
  {
    source: 'tfl',
    href: 'https://tfl.gov.uk/corporate/terms-and-conditions/transport-data-service',
    lines: [
      'Powered by TfL Open Data.',
      'Contains OS data \u00a9 Crown copyright and database rights 2016.',
      'Geomni UK Map data \u00a9 and database rights [2019].',
    ],
  },
  {
    source: 'traffic_scotland',
    href: 'https://www.traffic.gov.scot/',
    lines: ['Traffic camera images supplied by Traffic Scotland.'],
  },
  {
    source: 'traffic_wales',
    href: 'https://traffic.wales/developers',
    lines: ['Camera data sourced from Traffic Wales.'],
  },
  {
    source: 'northern_ireland',
    href: 'https://www.trafficwatchni.com/twni/crown-copyright',
    lines: [
      'Camera data from the DfI Traffic Information and Control Centre.',
      '\u00a9 Crown copyright, licensed under the Open Government Licence v3.0.',
    ],
  },
  {
    source: 'essex',
    href: 'https://www.essex.gov.uk/about-essexgovuk/terms-and-conditions',
    lines: [
      'Camera images from Essex Highways.',
      '\u00a9 Essex County Council.',
    ],
  },
  {
    source: 'openstreetmap',
    href: 'https://www.openstreetmap.org/copyright',
    lines: [
      'Map tiles, and the road geometry used to place Welsh, Northern Irish',
      'and Essex cameras, \u00a9 OpenStreetMap contributors, licensed under the ODbL.',
    ],
  },
]

const CREDIT_LABELS = {
  ...SOURCE_LABELS,
  openstreetmap: 'OpenStreetMap',
}

// Colour-coded badge shown next to a camera's name so its source is
// identifiable at a glance - used as a fallback for any source without a
// logo below.
const SOURCE_COLORS = {
  national_highways: '#00549f',
  tfl: '#dc241f',
  traffic_scotland: '#0f7b43',
  traffic_wales: '#a3122a',
  northern_ireland: '#1d7a4c',
  essex: '#5a3d8a',
}

// Each provider's own logo, downloaded from their official site
// (frontend/public/logos) - shown in the camera preview panel only, not
// the source filter list (plain text reads better at that small size).
const SOURCE_LOGOS = {
  national_highways: '/logos/national_highways_full.png',
  tfl: '/logos/tfl_full.png',
  traffic_scotland: '/logos/traffic_scotland_full.png',
  traffic_wales: '/logos/traffic_wales_full.png',
  northern_ireland: '/logos/northern_ireland_full.png',
}

function SourceBadge({ source }) {
  const logo = SOURCE_LOGOS[source]
  const label = SOURCE_LABELS[source] || source
  const color = SOURCE_COLORS[source] || '#666'

  if (logo) {
    return <img className="source-badge source-badge-logo" src={logo} alt={label} title={label} />
  }

  return (
    <span className="source-badge" style={{ backgroundColor: color }}>
      {label}
    </span>
  )
}

// Wraps the leaflet.locatecontrol plugin so it renders under the zoom
// control with the same look and feel as OpenStreetMap/Leaflet's own UI.
function LocateControl() {
  const map = useMap()

  useEffect(() => {
    const control = locate({
      position: 'topright',
      flyTo: true,
      keepCurrentZoomLevel: false,
      initialZoomLevel: 14,
      strings: { title: 'Go to my location' },
    }).addTo(map)

    return () => control.remove()
  }, [map])

  return null
}

// Traffic-level colour scale: few/no vehicles reads as blue, heavy traffic
// as red. Anything at or above this count is treated as "full red".
const MAX_VEHICLES_FOR_COLOR = 12
const LOW_TRAFFIC_COLOR = [46, 127, 190] // blue
const HIGH_TRAFFIC_COLOR = [229, 113, 70] // coral
const UNAVAILABLE_COLOR = '#a0a0a0'

function trafficColor(vehicles) {
  if (vehicles === undefined || vehicles === null) return UNAVAILABLE_COLOR

  const t = Math.min(vehicles / MAX_VEHICLES_FOR_COLOR, 1)

  const rgb = LOW_TRAFFIC_COLOR.map((from, i) =>
    Math.round(from + (HIGH_TRAFFIC_COLOR[i] - from) * t)
  )

  return `rgb(${rgb.join(',')})`
}

// Every camera is drawn onto one shared <canvas> rather than as its own DOM
// element: with ~5,000 cameras, per-marker DOM (and a React component and
// Leaflet popup for each) made every zoom and pan crawl. The icon is
// rendered to an SVG once, rasterised into an <img>, and stamped onto the
// canvas in the middle of each circle.
function renderIconSvg(icon) {
  const container = document.createElement('div')
  const root = createRoot(container)

  flushSync(() => root.render(icon))

  const svg = container.innerHTML
  root.unmount()

  return svg
}

const MARKER_RADIUS = 9
const MARKER_ICON_SIZE = 12

// Stamped onto the canvas from a pre-rendered bitmap, not the SVG itself:
// drawing an SVG <img> re-rasterises it on every call, which across ~5,000
// markers per frame was most of the cost of a zoom. Rendered at the
// screen's pixel density so the icon stays crisp.
const cameraIconBitmap = (async () => {
  const image = new Image()
  image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(
    renderIconSvg(<IoCameraOutline color="#fff" size={MARKER_ICON_SIZE} />)
  )}`

  await image.decode()

  const scale = window.devicePixelRatio || 1
  const bitmap = document.createElement('canvas')
  bitmap.width = bitmap.height = Math.ceil(MARKER_ICON_SIZE * scale)
  bitmap.getContext('2d').drawImage(image, 0, 0, bitmap.width, bitmap.height)

  return bitmap
})().catch(() => null)

// Set once the bitmap is ready - markers wait for it, or the first frame
// would paint circles with no icons in them.
let CAMERA_ICON = null

const CameraDot = L.CircleMarker.extend({
  _updatePath() {
    L.CircleMarker.prototype._updatePath.call(this)

    const ctx = this._renderer._ctx

    if (!ctx || !CAMERA_ICON || this._empty()) return

    const { x, y } = this._point
    const half = MARKER_ICON_SIZE / 2

    ctx.drawImage(CAMERA_ICON, x - half, y - half, MARKER_ICON_SIZE, MARKER_ICON_SIZE)
  },
})

function markerStyle(camera) {
  return {
    radius: MARKER_RADIUS,
    weight: 2,
    color: '#254865',
    fillColor: trafficColor(camera.vehicles),
    fillOpacity: 0.9,
  }
}

// Owns the camera markers directly in Leaflet rather than as thousands of
// React children. Each poll updates markers in place - restyling ones that
// changed, adding new ones, dropping ones that are gone - instead of
// tearing them all down and rebuilding.
function CameraLayer({ cameras, onSelect }) {
  const map = useMap()
  const [iconReady, setIconReady] = useState(false)
  const [layer] = useState(() => ({
    renderer: L.canvas({ padding: 0.5 }),
    group: L.layerGroup(),
    dots: new Map(),
  }))

  useEffect(() => {
    let cancelled = false
    cameraIconBitmap.then((bitmap) => {
      CAMERA_ICON = bitmap
      if (!cancelled) setIconReady(true)
    })
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    layer.group.addTo(map)
    return () => {
      layer.group.remove()
    }
  }, [map, layer])

  useEffect(() => {
    if (!iconReady) return

    const seen = new Set()

    for (const camera of cameras) {
      seen.add(camera.id)

      let dot = layer.dots.get(camera.id)

      if (!dot) {
        dot = new CameraDot([camera.latitude, camera.longitude], {
          ...markerStyle(camera),
          renderer: layer.renderer,
        })
        dot.on('click', () => onSelect(dot.camera))
        dot.addTo(layer.group)
        layer.dots.set(camera.id, dot)
      } else {
        const style = markerStyle(camera)

        if (dot.options.fillColor !== style.fillColor) dot.setStyle(style)

        const { lat, lng } = dot.getLatLng()
        if (lat !== camera.latitude || lng !== camera.longitude) {
          dot.setLatLng([camera.latitude, camera.longitude])
        }
      }

      dot.camera = camera
    }

    for (const [id, dot] of layer.dots) {
      if (!seen.has(id)) {
        dot.remove()
        layer.dots.delete(id)
      }
    }
  }, [cameras, iconReady, layer, onSelect])

  return null
}

function TrafficHistory({ cameraId }) {
  const [points, setPoints] = useState([])
  const [hoverIndex, setHoverIndex] = useState(null)

  useEffect(() => {
    let cancelled = false

    const load = () => {
      fetch(`/api/cameras/${cameraId}/history`)
        .then((response) => response.json())
        .then((data) => {
          if (!cancelled) setPoints(data)
        })
        .catch(() => {})
    }

    load()

    const timer = setInterval(load, POLL_INTERVAL_MS)

    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [cameraId])

  if (points.length < 2) {
    return <p className="history-empty">Not enough history yet.</p>
  }

  const width = 260
  const height = 60

  // A null count means the camera was unavailable at that point (showing a
  // placeholder or a blank frame) - drawn as a shaded gap in the line, never
  // as a zero.
  const values = points.map((point) => point.v).filter((v) => v !== null)

  if (values.length === 0) {
    return <p className="history-empty">No readings - the camera has been unavailable.</p>
  }

  const max = Math.max(...values, 1)

  const xForIndex = (i) => (i / (points.length - 1)) * width
  const yForValue = (v) => height - (v / max) * height

  const segments = []
  const gaps = []
  let run = []

  points.forEach((point, i) => {
    if (point.v === null) {
      if (run.length) segments.push(run)
      run = []

      const previous = gaps[gaps.length - 1]
      if (previous && previous.end === i - 1) previous.end = i
      else gaps.push({ start: i, end: i })
    } else {
      run.push(`${xForIndex(i).toFixed(1)},${yForValue(point.v).toFixed(1)}`)
    }
  })

  if (run.length) segments.push(run)

  // Each gap is shaded half a step either side of its points, so a single
  // unavailable reading still shows up as a visible band.
  const halfStep = width / (points.length - 1) / 2

  const setHoverFromClientX = (clientX, rect) => {
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width))
    setHoverIndex(Math.round(ratio * (points.length - 1)))
  }

  const handleMouseMove = (event) => {
    setHoverFromClientX(event.clientX, event.currentTarget.getBoundingClientRect())
  }

  const handleTouchMove = (event) => {
    const touch = event.touches[0]
    if (touch) setHoverFromClientX(touch.clientX, event.currentTarget.getBoundingClientRect())
  }

  const hovered = hoverIndex !== null ? points[hoverIndex] : null

  return (
    <div className="history">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        preserveAspectRatio="none"
        className="history-graph"
        onMouseMove={handleMouseMove}
        onMouseLeave={() => setHoverIndex(null)}
        onTouchStart={handleTouchMove}
        onTouchMove={handleTouchMove}
        onTouchEnd={() => setHoverIndex(null)}
      >
        {gaps.map((gap) => (
          <rect
            key={gap.start}
            className="history-gap"
            x={Math.max(0, xForIndex(gap.start) - halfStep)}
            width={Math.min(width, xForIndex(gap.end) + halfStep) - Math.max(0, xForIndex(gap.start) - halfStep)}
            y={0}
            height={height}
          />
        ))}
        {segments.map((segment) =>
          segment.length > 1
            ? <polyline key={segment[0]} points={segment.join(' ')} />
            : <circle key={segment[0]} className="history-point" cx={segment[0].split(',')[0]} cy={segment[0].split(',')[1]} r={1.5} />
        )}
        {hovered && (
          <>
            <line
              className="history-hover-line"
              x1={xForIndex(hoverIndex)}
              x2={xForIndex(hoverIndex)}
              y1={0}
              y2={height}
            />
            {hovered.v !== null && (
              <circle
                className="history-hover-dot"
                cx={xForIndex(hoverIndex)}
                cy={yForValue(hovered.v)}
                r={3}
              />
            )}
          </>
        )}
      </svg>

      {hovered && (
        <div
          className="history-tooltip"
          style={{
            left: `${(xForIndex(hoverIndex) / width) * 100}%`,
            // Slide the label's anchor with the cursor - left-aligned at the
            // chart's start, centred in the middle, right-aligned at its end -
            // so it never overhangs the panel, which clips anything outside.
            transform: `translate(-${(xForIndex(hoverIndex) / width) * 100}%, -100%)`,
          }}
        >
          {hovered.v === null
            ? <>Camera unavailable at {hovered.t.slice(11, 16)}</>
            : <><strong>{hovered.v}</strong> vehicles at {hovered.t.slice(11, 16)}</>}
        </div>
      )}

      <div className="history-caption">
        <span>{points[0].t.slice(11, 16)}</span>
        <span>peak {max}</span>
        <span>{points[points.length - 1].t.slice(11, 16)}</span>
      </div>
    </div>
  )
}

// A real link (so it can be crawled, and opened in a new tab), that moves
// the map without a page load when clicked normally.
function MapLink({ href, onNavigate, children }) {
  const handleClick = (event) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return

    event.preventDefault()
    onNavigate(href)
  }

  return <a href={href} onClick={handleClick}>{children}</a>
}

function CameraPanel({ camera, onClose, onNavigate }) {
  // Keep rendering the last selected camera's data while closing, so the
  // panel has something to show while it slides out instead of going blank.
  const [displayCamera, setDisplayCamera] = useState(camera)
  const [open, setOpen] = useState(false)
  const [imageExpanded, setImageExpanded] = useState(false)

  // Only the initial load per camera should show the placeholder - not
  // every periodic cache-busted refresh of the same feed.
  const [imageLoaded, setImageLoaded] = useState(false)

  useEffect(() => {
    if (camera) {
      setDisplayCamera(camera)
      // Mount in the closed position first, then flip to open on the next
      // frame so the browser actually animates the transition in rather
      // than just appearing already-open.
      const raf = requestAnimationFrame(() => setOpen(true))
      return () => cancelAnimationFrame(raf)
    }

    setOpen(false)
    setImageExpanded(false)
  }, [camera])

  useEffect(() => {
    // Reset per-camera UI state (lightbox, loading placeholder) whenever
    // the selected camera changes.
    setImageExpanded(false)
    setImageLoaded(false)
  }, [displayCamera?.id])

  // Camera feeds are single static images at a fixed URL - re-fetch on a
  // timer via a cache-busting query param rather than relying on the
  // browser to notice the source has changed.
  const [refreshedAt, setRefreshedAt] = useState(() => Date.now())

  useEffect(() => {
    if (!camera) return

    const timer = setInterval(() => setRefreshedAt(Date.now()), IMAGE_REFRESH_MS)

    return () => clearInterval(timer)
  }, [camera?.id])

  if (!displayCamera) return null

  const imageSrc = displayCamera.image_url
    ? `${displayCamera.image_url}${displayCamera.image_url.includes('?') ? '&' : '?'}t=${refreshedAt}`
    : displayCamera.image_url

  return (
    <aside className={`panel camera-panel ${open ? 'panel-open' : ''}`}>
      <button className="panel-close" onClick={onClose} aria-label="Close">
        <IoCloseOutline aria-hidden="true" />
      </button>

      <div className="panel-image-frame">
        {!imageLoaded && (
          <div className="panel-image-loading">Loading…</div>
        )}

        <button className="panel-image-expand" onClick={() => setImageExpanded(true)} aria-label="Expand camera image" title="Expand camera image">
        <img
          className="panel-image"
          key={displayCamera.id}
          src={imageSrc}
          alt={displayCamera.name || `Camera ${displayCamera.id}`}
          onLoad={() => setImageLoaded(true)}
          onError={() => setImageLoaded(true)}
          style={{ visibility: imageLoaded ? 'visible' : 'hidden' }}
        />
        <span className="image-expand-label">Enlarge</span>
        </button>
      </div>

      <h2 className="panel-title">
        {displayCamera.name || `Camera ${displayCamera.id}`}
        <SourceBadge source={displayCamera.source} />
      </h2>

      <dl>
        <dt>Road</dt>
        <dd>
          {roadPath(displayCamera)
            ? <MapLink href={roadPath(displayCamera)} onNavigate={onNavigate}>{displayCamera.road}</MapLink>
            : displayCamera.road || '—'}
        </dd>

        <dt>Region</dt>
        <dd>
          {regionPath(displayCamera.source)
            ? (
              <MapLink href={regionPath(displayCamera.source)} onNavigate={onNavigate}>
                {REGION_LABELS[displayCamera.source]}
              </MapLink>
            )
            : '—'}
        </dd>

        <dt>Direction</dt>
        <dd>{displayCamera.direction || '—'}</dd>

        <dt>Provider</dt>
        <dd>{SOURCE_LABELS[displayCamera.source] || displayCamera.source}</dd>

        <dt>Vehicles</dt>
        <dd>{displayCamera.vehicles ?? '—'}</dd>
      </dl>

      <h3>Traffic history</h3>
      <TrafficHistory cameraId={displayCamera.id} />

      {imageExpanded && <CameraImageViewer key={displayCamera.id} src={imageSrc} name={displayCamera.name || `Camera ${displayCamera.id}`} onClose={() => setImageExpanded(false)} />}
    </aside>
  )
}

function cameraLabel(camera) {
  return camera.name || `Camera ${camera.id}`
}

function byName(a, b) {
  // numeric, so "M25 9/1A" comes before "M25 10/1A".
  return cameraLabel(a).localeCompare(cameraLabel(b), undefined, { numeric: true })
}

// The list for a road or region page - every camera on that road, or every
// road (and road-less camera) in that region.
function PlacePanel({ route, cameras, onClose, onNavigate }) {
  const matches = useMemo(() => cameras.filter((camera) => inRoute(route, camera)), [route, cameras])

  const roads = useMemo(() => {
    if (route.type !== 'region') return []

    const byRoad = new Map()

    for (const camera of matches) {
      const path = roadPath(camera)
      if (!path) continue

      const road = byRoad.get(path) || { path, name: camera.road, count: 0 }
      road.count += 1
      byRoad.set(path, road)
    }

    return [...byRoad.values()].sort((a, b) => compareRoads(a.name, b.name))
  }, [route, matches])

  if (matches.length === 0) return null

  const title = route.type === 'road'
    ? `${matches[0].road} traffic cameras`
    : `${REGION_LABELS[route.source]} traffic cameras`

  // On a road page every camera is listed; on a region page only the ones
  // no road page covers.
  const listed = (route.type === 'road' ? matches : matches.filter((camera) => !roadPath(camera))).sort(byName)
  const focusNavigate = (path) => onNavigate(path, { focus: true })

  return (
    <aside className="panel panel-open place-panel">
      <button className="panel-close" onClick={onClose} aria-label="Close">
        <IoCloseOutline aria-hidden="true" />
      </button>

      <h2>{title}</h2>
      <p className="place-summary">
        {matches.length} {matches.length === 1 ? 'camera' : 'cameras'}
      </p>

      {roads.length > 0 && (
        <>
          <h3>Cameras by road</h3>
          <ul className="place-list">
            {roads.map((road) => (
              <li key={road.path}>
                <MapLink href={road.path} onNavigate={focusNavigate}>{road.name}</MapLink>
                <span className="place-count">{road.count}</span>
              </li>
            ))}
          </ul>
        </>
      )}

      {listed.length > 0 && (
        <>
          {route.type === 'region' && <h3>Other cameras</h3>}
          <ul className="place-list">
            {listed.map((camera) => (
              <li key={camera.id}>
                <MapLink href={cameraPath(camera)} onNavigate={focusNavigate}>{cameraLabel(camera)}</MapLink>
              </li>
            ))}
          </ul>
        </>
      )}
    </aside>
  )
}

// Moves the map to whatever the URL names - once the cameras have loaded,
// and again only when `focusKey` changes (arriving from a link or the back
// button), never on a poll or a plain marker click.
function MapFocus({ route, cameras, focusKey }) {
  const map = useMap()
  const focusedKey = useRef(null)

  useEffect(() => {
    if (cameras.length === 0 || focusedKey.current === focusKey) return

    const animate = focusedKey.current !== null
    focusedKey.current = focusKey

    if (route.type === 'camera') {
      const camera = cameras.find((c) => c.id === route.id)

      if (camera) map.setView([camera.latitude, camera.longitude], Math.max(map.getZoom(), 14), { animate })

      return
    }

    const matches = cameras.filter((camera) => inRoute(route, camera))

    if (matches.length === 0) return

    map.fitBounds(L.latLngBounds(matches.map((camera) => [camera.latitude, camera.longitude])), {
      // Leave room for the list panel down the right.
      paddingTopLeft: [40, 40],
      paddingBottomRight: [Math.min(360, window.innerWidth / 2), 40],
      maxZoom: 14,
      animate,
    })
  }, [map, route, cameras, focusKey])

  return null
}

function pageTitle(route, cameras) {
  if (route.type === 'camera') {
    const camera = cameras.find((c) => c.id === route.id)
    if (camera) return `${cameraLabel(camera)} traffic camera | OpenHighways`
  }

  if (route.type === 'road') {
    const camera = cameras.find((c) => inRoute(route, c))
    if (camera) return `${camera.road} traffic cameras | OpenHighways`
  }

  if (route.type === 'region') return `${REGION_LABELS[route.source]} traffic cameras | OpenHighways`

  return 'OpenHighways - UK Traffic Cameras'
}

// Where closing a camera goes back to: the road/region list it was opened
// from, or the plain map.
function returnPathFor(route, path) {
  if (route.type === 'road' || route.type === 'region') return path

  return '/'
}

// Sits bottom-left, opposite Leaflet's own attribution. Providers require
// their credit to be shown, so the list of names is always visible and the
// toggle only expands the full statements rather than hiding the credit.
function SourceCredits() {

  const [open, setOpen] = useState(false)

  return (
    <div className="source-credits">

      <button
        className="source-credits-toggle"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
      >
        <span>
          Camera data:{' '}
          {SOURCE_CREDITS.map((credit) => CREDIT_LABELS[credit.source]).join(' \u00b7 ')}
        </span>
        <span aria-hidden="true">{open ? '\u2715' : '\u24d8'}</span>
      </button>

      {open && (
        <dl className="source-credits-detail">
          {SOURCE_CREDITS.map((credit) => (
            <div key={credit.source}>
              <dt>
                <a href={credit.href} target="_blank" rel="noreferrer">
                  {CREDIT_LABELS[credit.source]}
                </a>
              </dt>
              <dd>{credit.lines.join(' ')}</dd>
            </div>
          ))}
        </dl>
      )}

    </div>
  )
}

const SEARCH_RESULT_LIMIT = 8

// Search box at the top of the panel: matches a camera's name, road or id and
// opens the chosen camera, flying the map to it.
function CameraSearch({ cameras, onSelect }) {
  const [query, setQuery] = useState('')
  const [open, setOpen] = useState(false)
  const box = useRef(null)

  // Clicking anywhere outside the search closes the dropdown.
  useEffect(() => {
    const handleClick = (event) => {
      if (box.current && !box.current.contains(event.target)) setOpen(false)
    }

    document.addEventListener('mousedown', handleClick)

    return () => document.removeEventListener('mousedown', handleClick)
  }, [])

  const results = useMemo(() => {
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean)

    if (terms.length === 0) return []

    const matches = []

    for (const camera of cameras) {
      const haystack = `${camera.name || ''} ${camera.road || ''} ${camera.id}`.toLowerCase()

      if (terms.every((term) => haystack.includes(term))) {
        matches.push(camera)
        if (matches.length === SEARCH_RESULT_LIMIT) break
      }
    }

    return matches
  }, [query, cameras])

  const choose = (camera) => {
    setQuery('')
    onSelect(camera)
  }

  return (
    <div className="camera-search" ref={box}>
      <input
        type="search"
        className="camera-search-input"
        placeholder="Search road or camera…"
        aria-label="Search cameras"
        value={query}
        onChange={(event) => {
          setQuery(event.target.value)
          setOpen(true)
        }}
        onFocus={() => setOpen(true)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && results.length > 0) choose(results[0])
          if (event.key === 'Escape') setQuery('')
        }}
      />

      {open && query.trim() && (
        <ul className="camera-search-results">
          {results.length === 0 && <li className="camera-search-empty">No cameras found</li>}
          {results.map((camera) => (
            <li key={camera.id}>
              <button type="button" onClick={() => choose(camera)}>
                {cameraLabel(camera)}
                {camera.road && <span className="camera-search-road">{camera.road}</span>}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

function OverviewControl({ overviewKey }) {
  const map = useMap()
  useEffect(() => {
    if (overviewKey) map.flyTo(UK_CENTER, 6, { duration: 0.7 })
  }, [map, overviewKey])
  return null
}

function App() {
  const [cameras, setCameras] = useState([])
  const [filtersOpen, setFiltersOpen] = useState(true)
  const [overviewKey, setOverviewKey] = useState(0)
  const [cameraError, setCameraError] = useState(false)
  // The URL is the source of truth for what's open - /camera/<id>,
  // /road/<road> or /region/<region> (see routes.js).
  const [route, setRoute] = useState(() => parseRoute(window.location.pathname))
  const [focusKey, setFocusKey] = useState(0)
  const returnPath = useRef(returnPathFor(route, window.location.pathname))
  const [refreshing, setRefreshing] = useState(false)
  const [hiddenSources, setHiddenSources] = useState(() => new Set())

  const sources = useMemo(
    () => [...new Set(cameras.map((camera) => camera.source))].sort(
      (a, b) => regionRank(a) - regionRank(b) || a.localeCompare(b)
    ),
    [cameras]
  )

  const sourceCounts = useMemo(() => {
    const counts = {}

    for (const camera of cameras) {
      counts[camera.source] = (counts[camera.source] || 0) + 1
    }

    return counts
  }, [cameras])

  const visibleCameras = useMemo(
    () => cameras.filter((camera) => !hiddenSources.has(camera.source)),
    [cameras, hiddenSources]
  )

  const toggleSource = (source) => {
    setHiddenSources((prev) => {
      const next = new Set(prev)

      if (next.has(source)) {
        next.delete(source)
      } else {
        next.add(source)
      }

      return next
    })
  }

  const loadCameras = () => {
    setRefreshing(true)

    return fetch('/api/cameras')
      .then((response) => {
        if (!response.ok) throw new Error('Cameras unavailable')
        return response.json()
      })
      .then((data) => { setCameras(data); setCameraError(false) })
      .catch(() => setCameraError(true))
      .finally(() => setRefreshing(false))
  }

  useEffect(() => {
    loadCameras()

    const timer = setInterval(loadCameras, POLL_INTERVAL_MS)

    return () => clearInterval(timer)
  }, [])

  const showRoute = useCallback((path, focus) => {
    const next = parseRoute(path)

    if (next.type !== 'camera') returnPath.current = returnPathFor(next, path)

    setRoute(next)
    if (focus) setFocusKey((key) => key + 1)
  }, [])

  const navigate = useCallback((path, { focus = false } = {}) => {
    if (path !== window.location.pathname) window.history.pushState(null, '', path)

    showRoute(path, focus)
  }, [showRoute])

  useEffect(() => {
    const handlePopState = () => showRoute(window.location.pathname, true)

    window.addEventListener('popstate', handlePopState)

    return () => window.removeEventListener('popstate', handlePopState)
  }, [showRoute])

  // A region whose cameras are filtered off the map is shown again when
  // its list is opened - otherwise the list names cameras you can't see.
  const openRegion = (source, path) => {
    setHiddenSources((prev) => {
      if (!prev.has(source)) return prev

      const next = new Set(prev)
      next.delete(source)

      return next
    })

    navigate(path, { focus: true })
  }

  const selectCamera = useCallback((camera) => navigate(cameraPath(camera)), [navigate])

  // Looked up in the latest poll each render, so the open panel's data
  // (e.g. vehicle count) stays fresh.
  const selected = useMemo(
    () => (route.type === 'camera' ? cameras.find((camera) => camera.id === route.id) ?? null : null),
    [route, cameras]
  )

  useEffect(() => {
    document.title = pageTitle(route, cameras)
  }, [route, cameras])

  return (
    <div className="app">
      <main className="map-workspace" aria-label="UK live traffic map">
      <div className="top-left-panel">
        {/* The page's one heading - the logo's alt text reads as its title. */}
        <div className="panel-header map-toolbar">
          <h1 className="app-title">
            <img className="app-logo" src="/logo.png" alt="OpenHighways" />
          </h1>

          <div className="toolbar-actions">
            <button className={`toolbar-button ${filtersOpen ? 'active' : ''}`} onClick={() => setFiltersOpen(!filtersOpen)} aria-label="Camera filters" aria-expanded={filtersOpen} title="Camera filters"><IoOptionsOutline /></button>
            <button className="toolbar-button" onClick={() => { navigate('/', { focus: true }); setOverviewKey((key) => key + 1) }} aria-label="Show UK overview" title="Show UK overview"><IoMapOutline /></button>

          <button
            className="refresh-button"
            onClick={loadCameras}
            disabled={refreshing}
            aria-label={refreshing ? 'Refreshing cameras' : 'Refresh cameras'}
            title="Refresh"
          >
            {refreshing
              ? <IoHourglassOutline className="refresh-icon" />
              : <IoRefresh className="refresh-icon" />}
          </button>
          </div>
        </div>

        <div className="map-discovery">
        <CameraSearch
          cameras={visibleCameras}
          onSelect={(camera) => navigate(cameraPath(camera), { focus: true })}
        />
        {!filtersOpen && <p className="camera-count">{visibleCameras.length.toLocaleString('en-GB')} cameras shown</p>}
        {cameraError && <p className="camera-feed-error" role="status">Camera updates unavailable. Retrying automatically.</p>}

        {filtersOpen && sources.length > 0 && (
          <div className="source-filter">
            <div className="filter-heading"><strong>Providers</strong><span>{visibleCameras.length.toLocaleString('en-GB')} cameras shown</span></div>
            {sources.map((source) => {
              const label = SOURCE_LABELS[source] || source

              return (
                // Only the checkbox toggles the filter - the name opens that
                // region's list of roads.
                <div key={source} className="source-filter-item">
                  <input
                    type="checkbox"
                    aria-label={`Show ${label} cameras`}
                    checked={!hiddenSources.has(source)}
                    onChange={() => toggleSource(source)}
                  />
                  {regionPath(source)
                    ? (
                      <MapLink href={regionPath(source)} onNavigate={(path) => openRegion(source, path)}>
                        {label}
                      </MapLink>
                    )
                    : <span>{label}</span>}
                  <span className="source-filter-count">{sourceCounts[source] ?? 0}</span>
                </div>
              )
            })}
          </div>
        )}

        {filtersOpen && <div className="app-footer">
          <a href="https://jamesdillon.uk" target="_blank" rel="noreferrer">jamesdillon.uk</a>
          <span>&middot;</span>
          <span>{APP_VERSION}</span>
          <span>&middot;</span>
          <a href={REPO_URL} target="_blank" rel="noreferrer">GitHub</a>
        </div>}
        </div>
      </div>

      <MapContainer
        center={UK_CENTER}
        zoom={6}
        zoomControl={false}
        className="map"
      >
        <ZoomControl position="topright" />
        <LocateControl />
        <TileLayer
          attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
          url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
          className="road-map-tiles"
        />

        <CameraLayer cameras={visibleCameras} onSelect={selectCamera} />
        <MapFocus route={route} cameras={cameras} focusKey={focusKey} />
        <OverviewControl overviewKey={overviewKey} />

        {/* One popup that follows the selection, not one bound to every
            marker - thousands of idle Leaflet popups were part of the lag. */}
        {selected && (
          <Popup
            key={selected.id}
            position={[selected.latitude, selected.longitude]}
            offset={[0, -MARKER_RADIUS]}
          >
            {selected.name || selected.id}
          </Popup>
        )}
      </MapContainer>

      <SourceCredits />
      <div className="map-legend" aria-label="Map legend"><span><i className="legend-dot" />Lighter traffic</span><span><i className="legend-dot legend-heavy" />More vehicles</span></div>

      {(route.type === 'road' || route.type === 'region') && (
        <PlacePanel
          route={route}
          cameras={cameras}
          onClose={() => navigate('/')}
          onNavigate={navigate}
        />
      )}

      <CameraPanel
        camera={selected}
        onClose={() => navigate(returnPath.current)}
        onNavigate={(path) => navigate(path, { focus: true })}
      />
      </main>
    </div>
  )
}

export default App

