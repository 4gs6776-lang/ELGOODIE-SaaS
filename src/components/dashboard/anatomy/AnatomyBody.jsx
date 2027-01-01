// =====================================================================
// GOODIE-MEDHUB — Procedural anatomical hologram (the 3D "asset")
//
// WHY PROCEDURAL (asset decision, see docs/PHASE-4B-DELIVERY.md):
//   Every downloadable full-body anatomy model that was investigated
//   failed the project's hard constraints:
//     - Z-Anatomy (CC-BY-SA): >100 MB exports — would dominate the PWA
//       precache and could block offline dashboard loading.
//     - NIH 3D catalogue: predominantly CC-BY-NC — non-commercial
//       licence is incompatible with a commercial hospital product.
//     - Khronos sample assets: no full-body anatomy model (a CC0 skull
//       only); region naming/selection impossible.
//   A procedural hologram instead guarantees: full-body coverage, the
//   exact six required regions as NAMED MESH GROUPS, an illuminated
//   heart with cardiovascular structures, ~8k triangles, zero download
//   (generated in-browser → offline-safe by construction), and no
//   third-party licence or attribution burden. Because nothing is
//   downloaded, fallback levels 1 (offline without cached model) and 5
//   (corrupted model) are structurally impossible — the ladder still
//   guards them for any future GLB-based renderer.
//
// GEOMETRY BUDGET: body lathe ~4k tris, regions ~1.5k, heart+aorta ~800,
// pedestal ~1k, particles 160 points. No textures; everything is
// unlit/emissive-friendly standard materials.
// =====================================================================
import { useMemo, useRef } from 'react'
import * as THREE from 'three'
import { useFrame } from '@react-three/fiber'
import { REGIONS } from '../../../lib/anatomy/anatomyRegions'
import { useSelectedRegion, setSelectedRegion } from '../../../lib/anatomy/anatomyState'

// Silhouette of the hologram body: [radius, height] control points,
// bottom (feet, y=0) → top (head, y=4.1). Lathe produces the smooth
// full-body volume from this profile.
const BODY_PROFILE = [
  [0.016, 0.0], [0.045, 0.008], [0.052, 0.03], [0.05, 0.09], // feet
  [0.072, 0.22], [0.083, 0.52], [0.088, 0.85], [0.086, 1.12], // calves→knees→thighs
  [0.118, 1.24], [0.128, 1.38], [0.122, 1.5], // pelvis
  [0.128, 1.62], [0.135, 1.78], [0.142, 1.92], // waist→abdomen
  [0.158, 2.02], [0.162, 2.12], [0.148, 2.24], // chest
  [0.132, 2.32], [0.072, 2.4], [0.056, 2.46], // shoulders
  [0.038, 2.52], [0.03, 2.58], // neck
  [0.075, 2.66], [0.093, 2.78], [0.098, 2.92], [0.086, 3.04], [0.05, 3.12], [0.012, 3.16], // head
]

// Region hit volumes: [key, position, args for CapsuleGeometry]
// positions are in body-space (y up). The volumes sit slightly proud of
// the silhouette so raycast clicks are forgiving.
const REGION_VOLUMES = [
  ['head', [0, 2.92, 0], [0.16, 0.28, 8]],
  ['thorax', [0, 2.1, 0], [0.24, 0.3, 8]],
  ['abdomen', [0, 1.82, 0], [0.2, 0.2, 8]],
  ['pelvis', [0, 1.5, 0], [0.2, 0.22, 8]],
  ['upper_limbs', [0.27, 1.86, 0], [0.13, 0.6, 8]],
  ['lower_limbs', [0, 0.75, 0], [0.2, 0.52, 8]],
]

// Human-heart-ish profile lathe points (side profile, y up, ~[-x..x]).
const HEART_PROFILE = [
  [0.0, 0.0], [0.035, 0.006], [0.06, 0.02], [0.075, 0.042],
  [0.08, 0.065], [0.072, 0.085], [0.055, 0.1], [0.032, 0.108],
  [0.012, 0.104], [0.0, 0.096],
]

function RegionVolume({ region, reduced }) {
  const [key, pos, args] = region
  const selected = useSelectedRegion()
  const isSel = selected === key
  const ref = useRef()
  const matRef = useRef()

  useFrame(({ clock }) => {
    if (!matRef.current) return
    const target = isSel ? 0.34 : 0
    // Smoothly fade the highlight in/out (skipped entirely when the
    // user prefers reduced motion — selection stays binary but calm).
    if (reduced) {
      matRef.current.opacity = isSel ? 0.3 : 0
    } else {
      matRef.current.opacity += (target - matRef.current.opacity) * 0.16
      if (isSel) {
        matRef.current.opacity = 0.26 + 0.08 * Math.sin(clock.elapsedTime * 3.4)
      }
    }
  })

  return (
    <mesh ref={ref} position={pos} onClick={(e) => { e.stopPropagation(); setSelectedRegion(isSel ? null : key) }}>
      <capsuleGeometry args={args} />
      <meshBasicMaterial
        ref={matRef}
        color="#7DF7DF"
        transparent
        opacity={0}
        depthWrite={false}
        side={THREE.DoubleSide}
      />
    </mesh>
  )
}

function Heart({ reduced }) {
  const group = useRef()
  useFrame(({ clock }) => {
    if (!group.current || reduced) return
    // Double-beat pulse, like a real ECG rhythm (lub-dub).
    const t = clock.elapsedTime % 2.4
    const beat = t < 0.14 ? 1.14 : t < 0.28 ? 1.05 : t < 0.44 ? 1.1 : 1
    const s = THREE.MathUtils.lerp(group.current.scale.x || 1, beat, 0.4)
    group.current.scale.setScalar(s)
  })
  const heartGeo = useMemo(() => {
    const pts = HEART_PROFILE.map(([x, y]) => new THREE.Vector2(Math.max(x, 0.0001), y))
    return new THREE.LatheGeometry(pts, 28)
  }, [])
  return (
    <group ref={group} position={[0, 2.05, 0.05]} rotation={[0.12, 0, -0.16]} scale={1.25}>
      <mesh geometry={heartGeo}>
        <meshStandardMaterial
          color="#FF8A8A"
          emissive="#F0554D"
          emissiveIntensity={2.6}
          transparent
          opacity={0.95}
          roughness={0.35}
          toneMapped={false}
        />
      </mesh>
      {/* aorta arch + descending vessel */}
      <mesh position={[-0.015, 0.09, 0]} rotation={[0, 0, 0.25]}>
        <torusGeometry args={[0.052, 0.012, 10, 24, Math.PI * 1.25]} />
        <meshStandardMaterial color="#FFB199" emissive="#F0554D" emissiveIntensity={1.6} transparent opacity={0.85} toneMapped={false} />
      </mesh>
      <mesh position={[-0.045, 0.02, 0]}>
        <cylinderGeometry args={[0.011, 0.011, 0.16, 10]} />
        <meshStandardMaterial color="#FFB199" emissive="#F0554D" emissiveIntensity={1.2} transparent opacity={0.7} toneMapped={false} />
      </mesh>
      {/* halo */}
      <pointLight color="#F0554D" intensity={0.6} distance={0.9} position={[0, 0.05, 0]} />
    </group>
  )
}

function SpineAndRibs() {
  const ribs = useMemo(() => [1.98, 2.06, 2.14, 2.21], [])
  return (
    <group>
      {/* spine */}
      <mesh position={[0, 1.55, -0.045]}>
        <cylinderGeometry args={[0.016, 0.02, 1.75, 10]} />
        <meshStandardMaterial color="#9BF3E2" emissive="#2BE4C4" emissiveIntensity={0.5} transparent opacity={0.4} depthWrite={false} />
      </mesh>
      {/* rib arcs */}
      {ribs.map((y, i) => (
        <mesh key={y} position={[0, y, 0]} rotation={[Math.PI / 2, 0, 0]}>
          <torusGeometry args={[0.13 + i * 0.008, 0.006, 8, 26, Math.PI * 1.2]} />
          <meshStandardMaterial color="#9BF3E2" emissive="#2BE4C4" emissiveIntensity={0.4} transparent opacity={0.32} depthWrite={false} />
        </mesh>
      ))}
    </group>
  )
}

function Limbs() {
  // Arms and legs as separate capsule limbs — a lathe body is
  // rotationally symmetric, so without these the hologram reads as a
  // vase rather than a human figure.
  const limbMat = (
    <meshPhongMaterial
      color="#39E9C8"
      emissive="#17BFA6"
      emissiveIntensity={0.4}
      transparent
      opacity={0.16}
      depthWrite={false}
      shininess={80}
    />
  )
  return (
    <group>
      {/* upper arms, angled out from the shoulders */}
      <mesh position={[0.21, 2.22, 0]} rotation={[0, 0, -0.16]}>
        <capsuleGeometry args={[0.052, 0.44, 6, 12]} />
        {limbMat}
      </mesh>
      <mesh position={[-0.21, 2.22, 0]} rotation={[0, 0, 0.16]}>
        <capsuleGeometry args={[0.052, 0.44, 6, 12]} />
        {limbMat}
      </mesh>
      {/* forearms, closer to the body */}
      <mesh position={[0.255, 1.8, 0.02]} rotation={[0, 0, -0.1]}>
        <capsuleGeometry args={[0.042, 0.42, 6, 12]} />
        {limbMat}
      </mesh>
      <mesh position={[-0.255, 1.8, 0.02]} rotation={[0, 0, 0.1]}>
        <capsuleGeometry args={[0.042, 0.42, 6, 12]} />
        {limbMat}
      </mesh>
      {/* hands */}
      <mesh position={[0.28, 1.55, 0.02]}><sphereGeometry args={[0.055, 12, 12]} />{limbMat}</mesh>
      <mesh position={[-0.28, 1.55, 0.02]}><sphereGeometry args={[0.055, 12, 12]} />{limbMat}</mesh>
      {/* legs — split from the pelvis down */}
      <mesh position={[0.075, 0.85, 0]}>
        <capsuleGeometry args={[0.078, 1.15, 6, 12]} />
        {limbMat}
      </mesh>
      <mesh position={[-0.075, 0.85, 0]}>
        <capsuleGeometry args={[0.078, 1.15, 6, 12]} />
        {limbMat}
      </mesh>
      {/* shins */}
      <mesh position={[0.062, 0.32, 0]}>
        <capsuleGeometry args={[0.058, 0.6, 6, 12]} />
        {limbMat}
      </mesh>
      <mesh position={[-0.062, 0.32, 0]}>
        <capsuleGeometry args={[0.058, 0.6, 6, 12]} />
        {limbMat}
      </mesh>
      {/* feet */}
      <mesh position={[0.06, 0.03, 0.05]} rotation={[0.3, 0, 0]}>
        <capsuleGeometry args={[0.045, 0.1, 6, 12]} />
        {limbMat}
      </mesh>
      <mesh position={[-0.06, 0.03, 0.05]} rotation={[0.3, 0, 0]}>
        <capsuleGeometry args={[0.045, 0.1, 6, 12]} />
        {limbMat}
      </mesh>
    </group>
  )
}

function Pedestal({ reduced }) {
  const rings = useRef()
  useFrame(({ clock }) => {
    if (!rings.current || reduced) return
    rings.current.rotation.y = clock.elapsedTime * 0.35
  })
  return (
    <group position={[0, 0, 0]}>
      {/* light cone from the emitter up into the body */}
      <mesh position={[0, 1.0, 0]}>
        <coneGeometry args={[0.56, 2.0, 36, 1, true]} />
        <meshBasicMaterial color="#2BE4C4" transparent opacity={0.035} side={THREE.DoubleSide} depthWrite={false} blending={THREE.AdditiveBlending} />
      </mesh>
      {/* emitter platform */}
      <mesh position={[0, 0.02, 0]}>
        <cylinderGeometry args={[0.5, 0.56, 0.05, 40]} />
        <meshStandardMaterial color="#0B0B0F" metalness={0.7} roughness={0.3} emissive="#2BE4C4" emissiveIntensity={0.12} />
      </mesh>
      <mesh position={[0, 0.052, 0]}>
        <torusGeometry args={[0.42, 0.014, 10, 48]} />
        <meshStandardMaterial color="#2BE4C4" emissive="#2BE4C4" emissiveIntensity={1.8} toneMapped={false} />
      </mesh>
      {/* rotating gyro rings */}
      <group ref={rings} position={[0, 0.09, 0]}>
        <mesh rotation={[Math.PI / 2, 0, 0]}>
          <torusGeometry args={[0.3, 0.006, 8, 48]} />
          <meshBasicMaterial color="#5FF2D6" transparent opacity={0.6} blending={THREE.AdditiveBlending} depthWrite={false} />
        </mesh>
        <mesh rotation={[Math.PI / 2.6, 0, Math.PI / 3]}>
          <torusGeometry args={[0.34, 0.004, 8, 48]} />
          <meshBasicMaterial color="#2BE4C4" transparent opacity={0.4} blending={THREE.AdditiveBlending} depthWrite={false} />
        </mesh>
      </group>
    </group>
  )
}

function Motes({ reduced }) {
  const ref = useRef()
  const positions = useMemo(() => {
    const arr = new Float32Array(160 * 3)
    for (let i = 0; i < 160; i++) {
      const r = 0.5 + Math.random() * 0.55
      const a = Math.random() * Math.PI * 2
      arr[i * 3] = Math.cos(a) * r
      arr[i * 3 + 1] = 0.15 + Math.random() * 3.1
      arr[i * 3 + 2] = Math.sin(a) * r
    }
    return arr
  }, [])
  useFrame(({ clock }) => {
    if (!ref.current || reduced) return
    ref.current.rotation.y = clock.elapsedTime * 0.045
  })
  return (
    <points ref={ref}>
      <bufferGeometry>
        <bufferAttribute attach="attributes-position" args={[positions, 3]} />
      </bufferGeometry>
      <pointsMaterial color="#7DF7DF" size={0.014} transparent opacity={0.55} depthWrite={false} blending={THREE.AdditiveBlending} sizeAttenuation />
    </points>
  )
}

// The full-body hologram: silhouette shell + named region volumes +
// heart + cardiovascular hints + pedestal. `reduced` disables all idle
// animation (fallback ladder level 8).
export default function AnatomyBody({ reduced = false }) {
  const bodyGeo = useMemo(() => {
    const pts = BODY_PROFILE.map(([x, y]) => new THREE.Vector2(Math.max(x, 0.0001), y))
    return new THREE.LatheGeometry(pts, 44)
  }, [])

  return (
    <group>
      {/* translucent body shell */}
      <mesh geometry={bodyGeo}>
        <meshPhongMaterial
          color="#3CF0D2"
          emissive="#1BD9B8"
          emissiveIntensity={0.5}
          transparent
          opacity={0.2}
          depthWrite={false}
          side={THREE.DoubleSide}
          shininess={80}
        />
      </mesh>
      {/* inner fill for volume */}
      <mesh geometry={bodyGeo} scale={[0.86, 0.995, 0.86]}>
        <meshBasicMaterial color="#2BE4C4" transparent opacity={0.07} depthWrite={false} side={THREE.BackSide} blending={THREE.AdditiveBlending} />
      </mesh>

      <Limbs />
      <SpineAndRibs />
      <Heart reduced={reduced} />
      <Pedestal reduced={reduced} />
      <Motes reduced={reduced} />

      {/* selectable regions — same six keys as the SVG fallback */}
      {REGION_VOLUMES.map(([key, pos, args]) => (
        REGIONS.some((r) => r.mesh === key)
          ? <RegionVolume key={key} region={[key, pos, args]} reduced={reduced} />
          : null
      ))}
    </group>
  )
}
