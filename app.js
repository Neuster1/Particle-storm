import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';

// ─── KALMAN FILTER ────────────────────────────────────────────
class KalmanFilter1D {
  constructor(R = 0.01, Q = 0.001) {
    this.R = R; this.Q = Q;
    this.x = null; this.p = 1;
  }
  update(z) {
    if (this.x === null) { this.x = z; return z; }
    this.p += this.Q;
    const k = this.p / (this.p + this.R);
    this.x += k * (z - this.x);
    this.p *= (1 - k);
    return this.x;
  }
}

// Per-landmark kalman (21 landmarks × 3 axes × 2 hands)
function makeHandKalmans() {
  return Array.from({ length: 21 }, () => ({
    x: new KalmanFilter1D(), y: new KalmanFilter1D(), z: new KalmanFilter1D()
  }));
}

// ─── STATE ────────────────────────────────────────────────────
const state = {
  mode: 'IDLE', // IDLE | HOLDING | MENU_OPEN | TRANSFORMING
  activeShape: 'box',
  activeMaterial: 'neon',
  physicsOn: true,
  bloomOn: true,
  mirrorOn: false,
  gravityOn: true,
  snapOn: false,
  frozen: false,
  objects: [],
  grabbedObject: null,
  undoStack: [],
  hands: { left: null, right: null },
  handKalmans: { Left: makeHandKalmans(), Right: makeHandKalmans() },
  graceCounters: { Left: 0, Right: 0 },
  GRACE_FRAMES: 8,
  gestureHistory: [],
  lastGesture: null,
  gestureFrames: 0,
  lastClapTime: 0,
  clapCount: 0,
  palmHoldStart: { Left: 0, Right: 0 },
};

// ─── THREE.JS SCENE SETUP ─────────────────────────────────────
const canvas = document.getElementById('three-canvas');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.toneMapping = THREE.ReinhardToneMapping;
renderer.toneMappingExposure = 1.2;

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x07070f);
scene.fog = new THREE.FogExp2(0x07070f, 0.035);

const camera = new THREE.PerspectiveCamera(65, window.innerWidth / window.innerHeight, 0.1, 100);
camera.position.set(0, 3, 8);

const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.dampingFactor = 0.08;
controls.target.set(0, 1, 0);
controls.minDistance = 2; controls.maxDistance = 20;

// Bloom post-processing
const composer = new EffectComposer(renderer);
composer.addPass(new RenderPass(scene, camera));
const bloomPass = new UnrealBloomPass(
  new THREE.Vector2(window.innerWidth, window.innerHeight),
  1.2, 0.4, 0.1
);
composer.addPass(bloomPass);

// ─── LIGHTING ─────────────────────────────────────────────────
const ambientLight = new THREE.AmbientLight(0x1a1030, 0.8);
scene.add(ambientLight);

const dirLight = new THREE.DirectionalLight(0x4fc3f7, 1.5);
dirLight.position.set(5, 10, 5);
dirLight.castShadow = true;
dirLight.shadow.mapSize.set(2048, 2048);
scene.add(dirLight);

const fillLight = new THREE.PointLight(0xb47cff, 1.2, 20);
fillLight.position.set(-4, 4, -4);
scene.add(fillLight);

// ─── FLOOR GRID ───────────────────────────────────────────────
const gridHelper = new THREE.GridHelper(30, 30, 0x2a1a4a, 0x1a0f2e);
gridHelper.position.y = 0;
scene.add(gridHelper);

const floorGeo = new THREE.PlaneGeometry(30, 30);
const floorMat = new THREE.MeshStandardMaterial({
  color: 0x07050f, roughness: 0.9, metalness: 0.1
});
const floor = new THREE.Mesh(floorGeo, floorMat);
floor.rotation.x = -Math.PI / 2;
floor.receiveShadow = true;
scene.add(floor);

// ─── MATERIAL FACTORY ─────────────────────────────────────────
const MATERIAL_COLORS = {
  neon: 0x4fc3f7, glass: 0x88ccff, metal: 0xaaaacc,
  wireframe: 0x69ff47, hologram: 0x00e5ff, paint: 0xff6eaa
};

function createMaterial(type, color) {
  const c = color || MATERIAL_COLORS[type];
  switch (type) {
    case 'neon':
      return new THREE.MeshStandardMaterial({ color: c, emissive: c, emissiveIntensity: 0.6, roughness: 0.2, metalness: 0.3 });
    case 'glass':
      return new THREE.MeshPhysicalMaterial({ color: c, transparent: true, opacity: 0.35, roughness: 0, metalness: 0, transmission: 0.9, thickness: 0.5 });
    case 'metal':
      return new THREE.MeshStandardMaterial({ color: c, roughness: 0.1, metalness: 0.95 });
    case 'wireframe':
      return new THREE.MeshBasicMaterial({ color: c, wireframe: true });
    case 'hologram':
      return new THREE.MeshStandardMaterial({ color: c, emissive: c, emissiveIntensity: 1.0, transparent: true, opacity: 0.6, wireframe: Math.random() > 0.5 });
    case 'paint':
      return new THREE.MeshStandardMaterial({ color: c, roughness: 0.6, metalness: 0.0 });
    default:
      return new THREE.MeshStandardMaterial({ color: c });
  }
}

// ─── GEOMETRY FACTORY ─────────────────────────────────────────
function createGeometry(type, scale = 1) {
  switch (type) {
    case 'box':       return new THREE.BoxGeometry(scale, scale, scale);
    case 'sphere':    return new THREE.SphereGeometry(scale * 0.55, 32, 16);
    case 'cylinder':  return new THREE.CylinderGeometry(scale * 0.35, scale * 0.35, scale, 16);
    case 'cone':      return new THREE.ConeGeometry(scale * 0.4, scale * 1.1, 16);
    case 'torus':     return new THREE.TorusGeometry(scale * 0.35, scale * 0.15, 12, 32);
    default:          return new THREE.BoxGeometry(scale, scale, scale);
  }
}

// ─── SPAWN OBJECT ─────────────────────────────────────────────
function spawnObject(type, mat, position, scale = 1) {
  const geo = createGeometry(type, scale);
  const material = createMaterial(mat);
  const mesh = new THREE.Mesh(geo, material);
  mesh.castShadow = true; mesh.receiveShadow = true;
  mesh.position.copy(position);
  mesh.userData = { type, mat, vel: new THREE.Vector3(), angVel: new THREE.Vector3(), onGround: false };
  scene.add(mesh);
  state.objects.push(mesh);
  state.undoStack.push({ action: 'spawn', mesh });
  updateObjCount();
  return mesh;
}

// ─── DELETE OBJECT ────────────────────────────────────────────
function deleteObject(mesh) {
  scene.remove(mesh);
  state.objects = state.objects.filter(o => o !== mesh);
  particleBurst(mesh.position.clone(), 200);
  updateObjCount();
}

function updateObjCount() {
  document.getElementById('obj-count').textContent = state.objects.length;
}

// ─── PARTICLE BURST ───────────────────────────────────────────
const particles = [];
const particleGeo = new THREE.SphereGeometry(0.025, 4, 4);
const particleMat = new THREE.MeshBasicMaterial({ color: 0xb47cff });

function particleBurst(position, count = 200) {
  for (let i = 0; i < count; i++) {
    const p = new THREE.Mesh(particleGeo, particleMat.clone());
    p.position.copy(position);
    const vel = new THREE.Vector3(
      (Math.random() - 0.5) * 0.2,
      Math.random() * 0.2,
      (Math.random() - 0.5) * 0.2
    );
    p.userData.vel = vel;
    p.userData.life = 1;
    scene.add(p);
    particles.push(p);
  }
}

function updateParticles() {
  for (let i = particles.length - 1; i >= 0; i--) {
    const p = particles[i];
    p.userData.vel.y -= 0.003;
    p.position.add(p.userData.vel);
    p.userData.life -= 0.025;
    p.material.opacity = p.userData.life;
    p.material.transparent = true;
    if (p.userData.life <= 0) {
      scene.remove(p);
      particles.splice(i, 1);
    }
  }
}

// ─── SIMPLE PHYSICS ───────────────────────────────────────────
function updatePhysics() {
  if (!state.physicsOn || state.frozen) return;
  const gravity = state.gravityOn ? -0.005 : 0;
  for (const obj of state.objects) {
    if (obj === state.grabbedObject) continue;
    const d = obj.userData;
    if (d.vel) {
      d.vel.y += gravity;
      obj.position.add(d.vel);
      if (d.angVel) obj.rotation.x += d.angVel.x, obj.rotation.y += d.angVel.y;
      d.vel.multiplyScalar(0.98);
      if (d.angVel) d.angVel.multiplyScalar(0.95);
      if (obj.position.y < 0.5) {
        obj.position.y = 0.5;
        d.vel.y *= -0.35;
        d.vel.x *= 0.85; d.vel.z *= 0.85;
      }
    }
  }
}

// ─── HAND MESH RENDERING ──────────────────────────────────────
const CONNECTIONS = [
  [0,1],[1,2],[2,3],[3,4],
  [0,5],[5,6],[6,7],[7,8],
  [0,9],[9,10],[10,11],[11,12],
  [0,13],[13,14],[14,15],[15,16],
  [0,17],[17,18],[18,19],[19,20],
  [5,9],[9,13],[13,17]
];

const handMeshes = { Left: null, Right: null };

function buildHandMesh(handedness) {
  const group = new THREE.Group();
  const jointMat = new THREE.MeshStandardMaterial({ color: 0x4fc3f7, emissive: 0x4fc3f7, emissiveIntensity: 0.8, roughness: 0.2 });
  const boneMat = new THREE.MeshStandardMaterial({ color: 0xb47cff, emissive: 0x9c27b0, emissiveIntensity: 0.5, roughness: 0.3 });

  const joints = [];
  for (let i = 0; i < 21; i++) {
    const sphere = new THREE.Mesh(new THREE.SphereGeometry(0.018, 8, 6), jointMat.clone());
    sphere.castShadow = false;
    group.add(sphere);
    joints.push(sphere);
  }

  const bones = [];
  for (let i = 0; i < CONNECTIONS.length; i++) {
    const bone = new THREE.Mesh(new THREE.CylinderGeometry(0.007, 0.007, 1, 6), boneMat.clone());
    group.add(bone);
    bones.push(bone);
  }

  group.userData = { joints, bones };
  scene.add(group);
  handMeshes[handedness] = group;
  return group;
}

function updateHandMesh(handedness, landmarks) {
  if (!handMeshes[handedness]) buildHandMesh(handedness);
  const group = handMeshes[handedness];
  const { joints, bones } = group.userData;
  const aspect = window.innerWidth / window.innerHeight;

  for (let i = 0; i < 21; i++) {
    const lm = landmarks[i];
    if (!lm) continue;
    const mirror = state.mirrorOn ? 1 : -1;
    joints[i].position.set(
      mirror * (lm.x - 0.5) * 8 * aspect,
      -(lm.y - 0.5) * 6 + 2,
      -lm.z * 4 + 1
    );
  }

  CONNECTIONS.forEach(([a, b], i) => {
    const pa = joints[a].position;
    const pb = joints[b].position;
    const mid = pa.clone().add(pb).multiplyScalar(0.5);
    const len = pa.distanceTo(pb);
    const dir = pb.clone().sub(pa).normalize();
    bones[i].position.copy(mid);
    bones[i].scale.y = len;
    const up = new THREE.Vector3(0, 1, 0);
    const q = new THREE.Quaternion().setFromUnitVectors(up, dir);
    bones[i].quaternion.copy(q);
  });
}

function hideHandMesh(handedness) {
  if (handMeshes[handedness]) {
    scene.remove(handMeshes[handedness]);
    handMeshes[handedness] = null;
  }
}

// ─── GESTURE RECOGNITION ──────────────────────────────────────
function dist2D(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function isFingerUp(lm, tip, pip) {
  return lm[tip].y < lm[pip].y;
}

function countFingers(lm) {
  const tips = [4, 8, 12, 16, 20];
  const pips = [3, 6, 10, 14, 18];
  let count = 0;
  // Thumb: check x distance
  if (Math.abs(lm[4].x - lm[2].x) > 0.04) count++;
  for (let i = 1; i < 5; i++) {
    if (isFingerUp(lm, tips[i], pips[i])) count++;
  }
  return count;
}

function isPinch(lm) {
  return dist2D(lm[4], lm[8]) < 0.05;
}

function isFist(lm) {
  return dist2D(lm[4], lm[9]) < 0.1 &&
    !isFingerUp(lm, 8, 6) && !isFingerUp(lm, 12, 10) &&
    !isFingerUp(lm, 16, 14) && !isFingerUp(lm, 20, 18);
}

function isFlatPalm(lm) {
  return isFingerUp(lm, 8, 6) && isFingerUp(lm, 12, 10) &&
    isFingerUp(lm, 16, 14) && isFingerUp(lm, 20, 18) &&
    isFingerUp(lm, 4, 3);
}

function isThumbUp(lm) {
  return lm[4].y < lm[3].y && !isFingerUp(lm, 8, 6) && !isFingerUp(lm, 12, 10);
}

function isThumbDown(lm) {
  return lm[4].y > lm[3].y + 0.05 && !isFingerUp(lm, 8, 6) && !isFingerUp(lm, 12, 10);
}

function isPoint(lm) {
  return isFingerUp(lm, 8, 6) && !isFingerUp(lm, 12, 10) && !isFingerUp(lm, 16, 14);
}

function isKarateChop(lm) {
  return isFingerUp(lm, 8, 6) && isFingerUp(lm, 12, 10) &&
    isFingerUp(lm, 16, 14) && isFingerUp(lm, 20, 18) &&
    Math.abs(lm[0].y - lm[9].y) > 0.15;
}

function isPalmFaceUp(lm) {
  return lm[9].y < lm[0].y && isFlatPalm(lm);
}

function isMagneticPoint(lm) {
  return isFingerUp(lm, 8, 6) && isFingerUp(lm, 12, 10) &&
    !isFingerUp(lm, 16, 14) && !isFingerUp(lm, 20, 18);
}

function recognizeGesture(lm) {
  if (!lm) return null;
  if (isFist(lm)) return 'fist';
  if (isPinch(lm)) return 'pinch';
  if (isThumbUp(lm)) return 'thumbup';
  if (isThumbDown(lm)) return 'thumbdown';
  if (isKarateChop(lm)) return 'karate';
  if (isMagneticPoint(lm)) return 'magnetic';
  if (isPoint(lm)) return 'point';
  if (isPalmFaceUp(lm)) return 'palmup';
  if (isFlatPalm(lm)) return 'flatpalm';
  const fc = countFingers(lm);
  if (fc === 5) return 'fiveFingers';
  if (fc >= 1 && fc <= 5) return `fingers_${fc}`;
  return 'idle';
}

// ─── LANDMARK → WORLD POSITION ────────────────────────────────
function lmToWorld(lm) {
  const aspect = window.innerWidth / window.innerHeight;
  const mirror = state.mirrorOn ? 1 : -1;
  return new THREE.Vector3(
    mirror * (lm.x - 0.5) * 8 * aspect,
    -(lm.y - 0.5) * 6 + 2,
    -lm.z * 4 + 1
  );
}

function wristWorld(hand) {
  if (!hand) return null;
  return lmToWorld(hand[0]);
}

function palmCenterWorld(hand) {
  if (!hand) return null;
  return lmToWorld(hand[9]);
}

function indexTipWorld(hand) {
  if (!hand) return null;
  return lmToWorld(hand[8]);
}

// ─── FIND NEAREST OBJECT ──────────────────────────────────────
function nearestObject(position, radius = 1.2) {
  let best = null, bestD = Infinity;
  for (const obj of state.objects) {
    const d = obj.position.distanceTo(position);
    if (d < radius && d < bestD) { best = obj; bestD = d; }
  }
  return best;
}

// ─── SET HUD MODE ─────────────────────────────────────────────
function setMode(mode) {
  state.mode = mode;
  const label = document.getElementById('mode-label');
  const dot = document.getElementById('mode-dot');
  label.textContent = mode;
  dot.className = 'mode-dot ' + mode.toLowerCase();
}

function showHint(text) {
  const bar = document.getElementById('gesture-hint-text');
  const container = document.getElementById('gesture-hint-bar');
  bar.textContent = text;
  container.classList.remove('hint-flash');
  void container.offsetWidth;
  container.classList.add('hint-flash');
}

// ─── GESTURE ACTION PROCESSOR ─────────────────────────────────
let prevWristRight = null, prevWristLeft = null;
let grabOffset = new THREE.Vector3();
let pinchStartDist = null;
let pinchStartScale = null;
let prevTwoHandAngle = null;
let freezePalmTimer = 0;
let palmUpTimer = { Left: 0, Right: 0 };
const PALM_HOLD_TIME = 48; // ~0.8s at 60fps

function processGestures() {
  const L = state.hands.left;
  const R = state.hands.right;
  const gL = L ? recognizeGesture(L) : null;
  const gR = R ? recognizeGesture(R) : null;

  // ── Freeze all fingers spread ──────────────────────────────
  if (gL === 'fiveFingers' && gR === 'fiveFingers') {
    freezePalmTimer++;
    if (freezePalmTimer === 40) {
      state.frozen = !state.frozen;
      showHint(state.frozen ? '❄ Physics frozen' : '▶ Physics resumed');
    }
  } else { freezePalmTimer = 0; }

  // ── Double clap reset ─────────────────────────────────────
  if (gL === 'flatpalm' && gR === 'flatpalm' && L && R) {
    const d = dist2D(L[9], R[9]);
    if (d < 0.08) {
      const now = Date.now();
      if (now - state.lastClapTime < 600) {
        state.clapCount++;
        if (state.clapCount >= 2) {
          camera.position.set(0, 3, 8);
          controls.target.set(0, 1, 0);
          showHint('🎯 Camera reset');
          state.clapCount = 0;
        }
      } else { state.clapCount = 1; }
      state.lastClapTime = now;
    }
  }

  // ── Gojo domain sign (both hands interlaced-ish close) ────
  if (L && R && gL === 'flatpalm' && gR === 'flatpalm') {
    const wristDist = dist2D(L[0], R[0]);
    if (wristDist < 0.15) {
      if (state.mode !== 'MENU_OPEN') {
        setMode('MENU_OPEN');
        showHint('✦ Domain Expansion — shape orb opened');
        showGojoOrb(L, R);
      }
    }
  }

  // ── Thumb up/down: undo / redo ────────────────────────────
  if (gR === 'thumbup') {
    const last = state.undoStack.pop();
    if (last?.action === 'spawn') { deleteObject(last.mesh); showHint('↩ Undone'); }
  }
  if (gR === 'thumbdown') showHint('↪ Nothing to redo');

  // ── Pinch both hands → spawn ──────────────────────────────
  if (gL === 'pinch' && gR === 'pinch' && L && R) {
    const handDist = dist2D(L[8], R[8]);
    if (pinchStartDist === null) {
      pinchStartDist = handDist;
      showHint('🤌 Pinching — pull apart to spawn');
    } else {
      const delta = handDist - pinchStartDist;
      if (delta > 0.12) {
        const midX = (L[8].x + R[8].x) / 2;
        const midY = (L[8].y + R[8].y) / 2;
        const spawnPos = new THREE.Vector3(
          (-(midX - 0.5) * 8 * (window.innerWidth / window.innerHeight)),
          -(midY - 0.5) * 6 + 2.5,
          1
        );
        const sc = Math.min(Math.max(delta * 3, 0.3), 2.5);
        spawnObject(state.activeShape, state.activeMaterial, spawnPos, sc);
        showHint(`✦ ${state.activeShape} spawned`);
        pinchStartDist = null;
      }
    }
    return;
  } else {
    pinchStartDist = null;
  }

  // ── Single hand right logic ───────────────────────────────
  if (R) {
    const wristR = wristWorld(R);
    const palmR = palmCenterWorld(R);

    // Fist grab / release
    if (gR === 'fist') {
      if (state.mode !== 'HOLDING') {
        const near = nearestObject(palmR, 1.2);
        if (near) {
          state.grabbedObject = near;
          grabOffset.subVectors(near.position, palmR);
          setMode('HOLDING');
          showHint('✊ Grabbed — move to reposition');
          controls.enabled = false;
        }
      } else if (state.grabbedObject) {
        state.grabbedObject.position.copy(palmR.clone().add(grabOffset));
        if (state.snapOn) {
          state.grabbedObject.position.x = Math.round(state.grabbedObject.position.x * 2) / 2;
          state.grabbedObject.position.z = Math.round(state.grabbedObject.position.z * 2) / 2;
        }
      }
    } else {
      if (state.mode === 'HOLDING' && state.grabbedObject) {
        // Throw: apply velocity from wrist movement
        if (prevWristRight) {
          state.grabbedObject.userData.vel = wristR.clone().sub(prevWristRight).multiplyScalar(0.6);
          state.grabbedObject.userData.angVel.set(
            (Math.random() - 0.5) * 0.08,
            (Math.random() - 0.5) * 0.08,
            0
          );
        }
        state.grabbedObject = null;
        setMode('IDLE');
        controls.enabled = true;
        showHint('🤲 Released');
      }
    }

    // Point + pinch quick tap → stamp copy
    if (gR === 'point') {
      const tipR = indexTipWorld(R);
      const near = nearestObject(tipR, 0.5);
      if (near) showHint('☝ Point at object — pinch to stamp copy');
    }

    // Karate chop → delete nearest
    if (gR === 'karate') {
      const tipR = indexTipWorld(R);
      const near = nearestObject(tipR, 1.5);
      if (near) {
        deleteObject(near);
        showHint('🥋 Chopped — object deleted!');
      }
    }

    // Magnetic attract
    if (gR === 'magnetic') {
      const tipR = indexTipWorld(R);
      for (const obj of state.objects) {
        const d = obj.position.distanceTo(tipR);
        if (d < 3 && obj !== state.grabbedObject) {
          const dir = tipR.clone().sub(obj.position).normalize();
          obj.userData.vel = obj.userData.vel || new THREE.Vector3();
          obj.userData.vel.addScaledVector(dir, 0.01 / Math.max(d, 0.5));
        }
      }
      showHint('🧲 Magnetic — attracting objects');
    }

    // Palm face-up → radial context menu hint
    if (gR === 'palmup') {
      palmUpTimer.Right++;
      if (palmUpTimer.Right === PALM_HOLD_TIME) {
        showHint('🌸 Context menu — choose: 1 Delete  2 Duplicate  3 Paint');
      }
    } else { palmUpTimer.Right = 0; }

    // Finger count selection while palm up
    const fc = countFingers(R);
    if (palmUpTimer.Right > PALM_HOLD_TIME && fc >= 1 && fc <= 3) {
      const near = nearestObject(palmR, 2);
      if (near) {
        if (fc === 1) { deleteObject(near); showHint('1️⃣ Deleted via menu'); palmUpTimer.Right = 0; }
        if (fc === 2) {
          const dup = spawnObject(near.userData.type || 'box', near.userData.mat || 'neon', near.position.clone().add(new THREE.Vector3(0.8, 0, 0)));
          showHint('2️⃣ Duplicated'); palmUpTimer.Right = 0;
        }
        if (fc === 3) {
          if (near.material) { near.material = createMaterial(state.activeMaterial); }
          showHint('3️⃣ Material painted'); palmUpTimer.Right = 0;
        }
      }
    }

    // Pinch single hand → scale
    if (gR === 'pinch' && state.mode === 'HOLDING' && state.grabbedObject) {
      if (pinchStartScale === null) pinchStartScale = state.grabbedObject.scale.x;
      // depth is approximated by wrist z movement
    }

    prevWristRight = wristR.clone();
  } else {
    prevWristRight = null;
    if (state.mode === 'HOLDING') {
      state.grabbedObject = null;
      setMode('IDLE');
      controls.enabled = true;
    }
  }

  // Left hand specifics
  if (L) {
    const wristL = wristWorld(L);
    const palmL = palmCenterWorld(L);

    // Flat palm hold → ground plane
    if (gL === 'flatpalm') {
      palmUpTimer.Left++;
      if (palmUpTimer.Left === 60) {
        const gp = new THREE.Mesh(
          new THREE.BoxGeometry(3, 0.05, 3),
          createMaterial('glass')
        );
        gp.position.copy(palmL);
        gp.receiveShadow = true;
        scene.add(gp);
        state.objects.push(gp);
        showHint('🛸 Ground plane placed');
        updateObjCount();
      }
    } else { palmUpTimer.Left = 0; }

    // Thumb up = undo
    if (gL === 'thumbup') {
      const last = state.undoStack.pop();
      if (last?.action === 'spawn') { deleteObject(last.mesh); showHint('↩ Undone (left thumb)'); }
    }

    prevWristLeft = wristL.clone();
  } else {
    prevWristLeft = null;
  }

  // ── Two-hand rotate ───────────────────────────────────────
  if (L && R && state.mode === 'HOLDING' && state.grabbedObject) {
    const angle = Math.atan2(L[9].y - R[9].y, L[9].x - R[9].x);
    if (prevTwoHandAngle !== null) {
      const delta = angle - prevTwoHandAngle;
      state.grabbedObject.rotation.y += delta * 2;
      state.grabbedObject.rotation.z += delta * 0.5;
    }
    prevTwoHandAngle = angle;
    setMode('TRANSFORMING');
    showHint('↩ Two-hand rotating');
  } else {
    prevTwoHandAngle = null;
    if (state.mode === 'TRANSFORMING') setMode('IDLE');
  }

  // ── Two-hand pinch-scale ──────────────────────────────────
  if (L && R && recognizeGesture(L) === 'pinch' && recognizeGesture(R) === 'pinch' && state.grabbedObject) {
    const d = dist2D(L[8], R[8]);
    if (pinchStartDist !== null) {
      const ratio = d / pinchStartDist;
      const s = Math.min(Math.max(pinchStartScale * ratio, 0.15), 4);
      state.grabbedObject.scale.setScalar(s);
    } else {
      pinchStartDist = d;
      pinchStartScale = state.grabbedObject.scale.x;
    }
    showHint('🔮 Scaling object');
  }
}

// ─── GOJO ORB ─────────────────────────────────────────────────
let gojoOrb = null;
function showGojoOrb(L, R) {
  if (gojoOrb) scene.remove(gojoOrb);
  const mid = {
    x: (L[0].x + R[0].x) / 2,
    y: (L[0].y + R[0].y) / 2
  };
  const pos = lmToWorld({ x: mid.x, y: mid.y, z: -0.1 });
  gojoOrb = new THREE.Mesh(
    new THREE.SphereGeometry(0.4, 32, 16),
    new THREE.MeshStandardMaterial({ color: 0x4fc3f7, emissive: 0x4fc3f7, emissiveIntensity: 1.5, transparent: true, opacity: 0.5 })
  );
  gojoOrb.position.copy(pos);
  scene.add(gojoOrb);
  setTimeout(() => { if (gojoOrb) { scene.remove(gojoOrb); gojoOrb = null; setMode('IDLE'); } }, 3000);
}

// ─── MEDIAPIPE SETUP ──────────────────────────────────────────
let handLandmarker = null;

async function initMediaPipe() {
  const { HandLandmarker, FilesetResolver } = await import(
    'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.8/vision_bundle.mjs'
  );
  const vision = await FilesetResolver.forVisionTasks(
    'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.8/wasm'
  );
  handLandmarker = await HandLandmarker.createFromOptions(vision, {
    baseOptions: {
      modelAssetPath: 'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task',
      delegate: 'GPU'
    },
    runningMode: 'VIDEO',
    numHands: 2,
    minHandDetectionConfidence: 0.6,
    minHandPresenceConfidence: 0.6,
    minTrackingConfidence: 0.5
  });
}

// ─── WEBCAM SETUP ─────────────────────────────────────────────
const video = document.getElementById('webcam');
let cameraRunning = false;

async function startCamera() {
  const stream = await navigator.mediaDevices.getUserMedia({ video: { width: 640, height: 480, facingMode: 'user' } });
  video.srcObject = stream;
  await new Promise(r => { video.onloadedmetadata = r; });
  cameraRunning = true;
  await initMediaPipe();
}

// ─── PIP CANVAS ───────────────────────────────────────────────
const pipCanvas = document.getElementById('pip-canvas');
const pipCtx = pipCanvas.getContext('2d');
pipCanvas.width = 160; pipCanvas.height = 100;

function drawPip() {
  if (!cameraRunning) return;
  pipCtx.save();
  pipCtx.scale(-1, 1);
  pipCtx.drawImage(video, -160, 0, 160, 100);
  pipCtx.restore();
}

// ─── HAND DETECTION LOOP ──────────────────────────────────────
let lastVideoTime = -1;
let frameCount = 0;

function detectHands() {
  if (!handLandmarker || !cameraRunning || video.readyState < 2) return;
  if (video.currentTime === lastVideoTime) return;
  lastVideoTime = video.currentTime;

  const result = handLandmarker.detectForVideo(video, performance.now());

  // Reset grace counters
  const detected = { Left: false, Right: false };

  if (result.landmarks && result.handednesses) {
    result.landmarks.forEach((lm, i) => {
      const hand = result.handednesses[i]?.[0]?.categoryName || 'Right';
      detected[hand] = true;
      state.graceCounters[hand] = 0;

      // Kalman smooth
      const kals = state.handKalmans[hand];
      const smoothed = lm.map((pt, j) => ({
        x: kals[j].x.update(pt.x),
        y: kals[j].y.update(pt.y),
        z: kals[j].z.update(pt.z)
      }));

      if (hand === 'Left') state.hands.left = smoothed;
      else state.hands.right = smoothed;

      updateHandMesh(hand, smoothed);
    });
  }

  // Grace period for missing hands
  for (const hand of ['Left', 'Right']) {
    if (!detected[hand]) {
      state.graceCounters[hand]++;
      if (state.graceCounters[hand] > state.GRACE_FRAMES) {
        if (hand === 'Left') state.hands.left = null;
        else state.hands.right = null;
        hideHandMesh(hand);
      }
    }
  }

  const anyHand = state.hands.left || state.hands.right;
  if (!anyHand) showHint('Show your hands to begin');
}

// ─── FPS COUNTER ──────────────────────────────────────────────
let fpsFrames = 0, fpsLast = performance.now();
function updateFPS() {
  fpsFrames++;
  const now = performance.now();
  if (now - fpsLast > 1000) {
    document.getElementById('fps-counter').textContent = fpsFrames;
    fpsFrames = 0; fpsLast = now;
  }
}

// ─── MAIN RENDER LOOP ─────────────────────────────────────────
let frameN = 0;
function animate() {
  requestAnimationFrame(animate);
  frameN++;

  controls.update();
  updatePhysics();
  updateParticles();

  if (frameN % 2 === 0) detectHands();
  if (frameN % 3 === 0 && cameraRunning) processGestures();
  if (frameN % 4 === 0) drawPip();

  // Animate Gojo orb
  if (gojoOrb) {
    gojoOrb.rotation.y += 0.03;
    gojoOrb.scale.setScalar(1 + Math.sin(Date.now() * 0.003) * 0.1);
  }

  // Animate fill light
  fillLight.position.x = Math.sin(Date.now() * 0.0005) * 5;
  fillLight.position.z = Math.cos(Date.now() * 0.0005) * 5;

  if (state.bloomOn) composer.render();
  else renderer.render(scene, camera);

  updateFPS();
}

// ─── RESIZE ───────────────────────────────────────────────────
window.addEventListener('resize', () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
  composer.setSize(window.innerWidth, window.innerHeight);
  bloomPass.setSize(window.innerWidth, window.innerHeight);
});

// ─── UI WIRING ────────────────────────────────────────────────
document.getElementById('start-btn').addEventListener('click', async () => {
  const overlay = document.getElementById('start-overlay');
  overlay.classList.add('hidden');
  await startCamera();
  showHint('✦ Camera ready — show your hands');
  setTimeout(() => overlay.remove(), 700);
});

// Shape picker
document.querySelectorAll('.shape-opt').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.shape-opt').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    state.activeShape = btn.dataset.shape;
    document.getElementById('active-shape-label').textContent = btn.textContent.trim().split(' ').slice(1).join(' ');
    showHint(`◈ Shape: ${state.activeShape}`);
  });
});

// Material picker
document.querySelectorAll('.mat-opt').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.mat-opt').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    state.activeMaterial = btn.dataset.mat;
    document.getElementById('active-material-label').textContent = btn.textContent.trim().split(' ').slice(1).join(' ');
    showHint(`◉ Material: ${state.activeMaterial}`);
  });
});

// Toggles
function setupToggle(id, chipId, stateKey, onFn, offFn) {
  const el = document.getElementById(id);
  const chip = document.getElementById(chipId);
  el.addEventListener('click', () => {
    state[stateKey] = !state[stateKey];
    chip.textContent = state[stateKey] ? 'ON' : 'OFF';
    chip.className = 'toggle-chip' + (state[stateKey] ? ' on' : '');
    if (state[stateKey] && onFn) onFn();
    if (!state[stateKey] && offFn) offFn();
  });
}

setupToggle('physics-toggle', 'physics-chip', 'physicsOn');
setupToggle('bloom-toggle', 'bloom-chip', 'bloomOn');
setupToggle('mirror-toggle', 'mirror-chip', 'mirrorOn');
setupToggle('gravity-toggle', 'gravity-chip', 'gravityOn');
setupToggle('snap-toggle', 'snap-chip', 'snapOn');

// Clear
document.getElementById('clear-btn').addEventListener('click', () => {
  for (const obj of [...state.objects]) { scene.remove(obj); }
  state.objects = [];
  state.undoStack = [];
  updateObjCount();
  showHint('⊘ Scene cleared');
});

// Screenshot
document.getElementById('screenshot-btn').addEventListener('click', () => {
  renderer.render(scene, camera);
  const a = document.createElement('a');
  a.download = 'hand-builder.png';
  a.href = canvas.toDataURL('image/png');
  a.click();
  showHint('📸 Screenshot saved');
});

// Gesture panel
const panel = document.getElementById('gesture-panel');
document.getElementById('gesture-panel-toggle').addEventListener('click', () => panel.classList.toggle('open'));
document.getElementById('close-panel').addEventListener('click', () => panel.classList.remove('open'));

// ─── START ────────────────────────────────────────────────────
animate();
