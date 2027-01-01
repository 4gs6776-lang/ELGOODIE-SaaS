// =====================================================================
// GOODIE-MEDHUB — Shared anatomical region selection state
//
// One tiny store, one source of truth. The 3D hologram, the SVG
// fallback, the region rail and the region context card ALL read and
// write the same selected region here, so switching renderers (3D ↔
// SVG fallback) or interacting through the keyboard never loses the
// selection.
//
// Deliberately the same pattern as src/lib/planEntitlements.js:
// module-level state + useSyncExternalStore — no context provider, no
// extra renders elsewhere, works across the lazy 3D chunk boundary.
// =====================================================================
import { useSyncExternalStore } from 'react'
import { REGION_KEYS } from './anatomyRegions'

let selected = null // region key or null
const listeners = new Set()

export function getSelectedRegion() {
  return selected
}

export function setSelectedRegion(key) {
  // Unknown keys are ignored, not stored — a typo can never paint a
  // fake region as "selected".
  if (key !== null && !REGION_KEYS.includes(key)) return
  if (selected === key) return
  selected = key
  listeners.forEach((fn) => fn())
}

export function clearSelectedRegion() {
  setSelectedRegion(null)
}

export function subscribeSelectedRegion(fn) {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

const getServerSnapshot = () => null

// React binding — returns the current region key (or null).
export function useSelectedRegion() {
  return useSyncExternalStore(subscribeSelectedRegion, getSelectedRegion, getServerSnapshot)
}
