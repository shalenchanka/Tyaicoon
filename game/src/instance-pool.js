import * as THREE from 'three';

// Instanced meshes pooled across tiles (docs/PERFORMANCE.md "Pooled instances").
//
// A tile used to own one InstancedMesh per furniture kind and per lamp part, so the draw calls grew with the
// number of tiles in view. A tile now owns *slots* (PooledSlot, a bare Object3D standing where the mesh stood in
// the tile's group, so names, visibility toggles and `material` lookups behave as before) and a pool owns one
// InstancedMesh per (geometry, material, level) that draws the instances of every active slot:
//
// - Active slot: its tile group chain is visible up to the scene, the slot's own `visible` is true, and its tile
//   is not cross-fading. The pool rebuilds its buffers when that set changes (tile shown, hidden, loaded, evicted),
//   never per frame. Instance data of a slot is immutable, so a rebuild is a copy.
// - Cross-fade (hlod-fade.js): the dither is one uniform per mesh, so a fading tile cannot share a draw with settled
//   tiles. While a tile fades, its slots leave the pool and a per-slot local mesh (the old per-tile mesh, same
//   instance data, tile-local frame) is drawn with the fade twin material; afterwards the slot rejoins the pool.
//   The dormant local mesh sits in the tile group with count 0 so that its buffers are uploaded and the tile's
//   programs (including the fade twin) are compiled before the tile is shown, exactly as with a per-tile mesh.
// - Leaf and HLOD-parent instances are pooled apart: picking treats them differently (tiles.js distantHit).
// - Per-instance culling (lamps): the pool partitions its own buffers by the view frustum, as lamp-culling.js did
//   per tile, with the visible instances first.

const FLOATS = 16;
const MIN_CAPACITY = 64;

// Stands for one tile's instanced mesh of one kind. `spec`: {name, geometry, material, matrices (Float32Array,
// 16 per instance, in the frame of this object), colors (Float32Array, 3 per instance, or null), records (one per
// instance, for picking), receiveShadow}.
export class PooledSlot extends THREE.Object3D {
  constructor(spec) {
    super();
    this.isPooledSlot = true;
    this.name = spec.name;
    this.spec = spec;
    this.count = spec.matrices.length / FLOATS;
    this.fading = false;
    this.local = null;
    this.tileKey = null;
    this.level = 'leaf';
    this.origin = null;
    this.userData.pooledArrays = [spec.matrices, spec.colors].filter(Boolean);
  }
  get material() { return this.spec.material; }
  get geometry() { return this.spec.geometry; }
}

// The mesh a slot draws with while its tile cross-fades: the per-tile mesh of the unpooled code, on the slot's own
// arrays (shared, not copied). Dormant (count 0, not visible) otherwise, but with its buffers in place so that the
// tile's upload step (gpu-streaming.js) sends them before the tile is shown, and its programs, fade twin included,
// are compiled with the tile's.
function localMesh(slot) {
  const {geometry, material, matrices, colors, receiveShadow} = slot.spec;
  const mesh = new THREE.InstancedMesh(geometry, material, 1);
  mesh.name = slot.name;
  mesh.receiveShadow = receiveShadow;
  mesh.instanceMatrix = new THREE.InstancedBufferAttribute(matrices, FLOATS);
  if (colors) mesh.instanceColor = new THREE.InstancedBufferAttribute(colors, 3);
  mesh.count = 0;
  mesh.visible = false;
  mesh.userData.pooledLocal = true;
  mesh.userData.featureAt = hit => slot.spec.records[hit.instanceId];
  return mesh;
}

function wake(slot) {
  const mesh = slot.local;
  mesh.count = slot.count;
  mesh.boundingSphere = null;
  mesh.visible = true;
}

function sleep(slot) {
  const mesh = slot.local;
  mesh.count = 0;
  mesh.visible = false;
}

function swap(array, i, j, stride) {
  let a = i * stride, b = j * stride;
  for (let k = 0; k < stride; k++, a++, b++) {
    const value = array[a];
    array[a] = array[b];
    array[b] = value;
  }
}

class Pool {
  constructor(owner, key, spec, level) {
    this.owner = owner;
    this.key = key;
    this.name = spec.name;
    this.geometry = spec.geometry;
    this.material = spec.material;
    this.receiveShadow = spec.receiveShadow;
    this.colored = Boolean(spec.colors);
    this.cull = Boolean(spec.cull);
    this.level = level;
    this.slots = [];
    this.flags = [];
    this.dirty = false;
    this.mesh = null;
    this.records = [];
    this.size = 0;
    this.capacity = 0;
    this.radius = 0;
    this.lastClip = new THREE.Matrix4().multiplyScalar(0);
  }

  active(slot) {
    if (slot.fading || !slot.count || !this.owner.enabled) return false;
    const scene = this.owner.scene;
    for (let o = slot; o; o = o.parent) {
      if (!o.visible) return false;
      if (o === scene) return true;
    }
    return false;
  }

  refresh() {
    for (let i = 0; i < this.slots.length; i++) {
      const on = this.active(this.slots[i]);
      if (on !== this.flags[i]) { this.flags[i] = on; this.dirty = true; }
    }
    if (this.dirty) this.compose();
  }

  ensure(count) {
    if (!count && !this.mesh) return;
    const capacity = Math.max(MIN_CAPACITY, 1 << Math.ceil(Math.log2(Math.max(1, count))));
    // Keep buffers that fit; shrink ones that are a lot too large.
    if (this.mesh && count <= this.capacity && !(this.capacity > 4 * MIN_CAPACITY && capacity < this.capacity / 2)) return;
    this.capacity = capacity;
    // One mesh object per pool for as long as the pool lives, only its buffers are replaced: three.js orders opaque
    // draws of one material by object depth and then by object id, and pools stand at the origin, so the id keeps
    // overlapping kinds (a lamp's pole and head) in the same order frame after frame.
    let mesh = this.mesh;
    if (mesh) mesh.dispose();  // frees the GPU buffers of the old arrays
    else {
      mesh = new THREE.InstancedMesh(this.geometry, this.material, 1);
      mesh.name = this.name;
      mesh.receiveShadow = this.receiveShadow;
      mesh.matrixAutoUpdate = false;
      mesh.userData.pooled = this;
      mesh.userData.level = this.level;
      mesh.userData.featureAt = hit => this.records[hit.instanceId];
      this.owner.group.add(mesh);
    }
    mesh.instanceMatrix = new THREE.InstancedBufferAttribute(new Float32Array(capacity * FLOATS), FLOATS).setUsage(THREE.DynamicDrawUsage);
    if (this.colored) mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 3), 3).setUsage(THREE.DynamicDrawUsage);
    mesh.count = 0;
    this.mesh = mesh;
    this.records.length = capacity;
  }

  compose() {
    this.dirty = false;
    const active = this.slots.filter((slot, i) => this.flags[i]);
    let total = 0;
    for (const slot of active) total += slot.count;
    this.ensure(total);
    this.size = total;
    if (!this.slots.length) { this.release(); return; }
    const mesh = this.mesh;
    if (!mesh) return;
    const matrices = mesh.instanceMatrix.array, colors = mesh.instanceColor?.array;
    let at = 0, scale2 = 0;
    for (const slot of active) {
      const {matrices: source, colors: tint, records} = slot.spec, n = slot.count, [ox, oy, oz] = slot.origin;
      const shift = ox || oy || oz;
      for (let i = 0; i < n; i++) {
        const from = i * FLOATS, to = (at + i) * FLOATS;
        for (let k = 0; k < FLOATS; k++) matrices[to + k] = source[from + k];
        if (shift) { matrices[to + 12] += ox; matrices[to + 13] += oy; matrices[to + 14] += oz; }
        if (this.cull) {
          for (let k = to; k < to + 12; k += 4) scale2 = Math.max(scale2, matrices[k] ** 2 + matrices[k + 1] ** 2 + matrices[k + 2] ** 2);
        }
        this.records[at + i] = records[i];
      }
      if (colors && tint) colors.set(tint, at * 3);
      at += n;
    }
    for (let i = total; i < this.records.length; i++) this.records[i] = undefined;
    mesh.count = total;
    mesh.instanceMatrix.clearUpdateRanges();
    mesh.instanceMatrix.addUpdateRange(0, Math.max(1, total * FLOATS));
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) {
      mesh.instanceColor.clearUpdateRanges();
      mesh.instanceColor.addUpdateRange(0, Math.max(1, total * 3));
      mesh.instanceColor.needsUpdate = true;
    }
    mesh.boundingSphere = null;
    if (total) mesh.computeBoundingSphere();
    mesh.visible = total > 0;
    if (this.cull) {
      const shape = this.geometry.boundingSphere ?? (this.geometry.computeBoundingSphere(), this.geometry.boundingSphere);
      this.radius = (shape.radius + shape.center.length()) * Math.sqrt(scale2) + 0.1;
      this.lastClip.multiplyScalar(0);
    }
  }

  release() {
    const mesh = this.mesh;
    if (!mesh) return;
    mesh.removeFromParent();
    mesh.dispose();
    this.mesh = null;
    this.capacity = this.size = 0;
    this.records.length = 0;
  }

  // Visible instances first, as lamp-culling.js did per tile (an off-screen lamp still lights the street through
  // its tile's light pool; the pool only decides what is drawn).
  frustumCull(clip, frustum) {
    const mesh = this.mesh;
    if (!mesh || !this.size) return;
    if (this.lastClip.equals(clip)) return;
    this.lastClip.copy(clip);
    const planes = frustum.planes, bounds = mesh.boundingSphere, size = this.size, radius = this.radius;
    const crossing = [];
    for (const plane of planes) {
      const d = plane.distanceToPoint(bounds.center);
      if (d < -bounds.radius - 0.1) { mesh.count = 0; return; }
      if (d < bounds.radius + 0.1) crossing.push(plane);
    }
    if (!crossing.length) { mesh.count = size; return; }
    const matrices = mesh.instanceMatrix.array, colors = mesh.instanceColor?.array, records = this.records;
    const inside = i => {
      const k = FLOATS * i, x = matrices[k + 12], y = matrices[k + 13], z = matrices[k + 14];
      for (let p = 0; p < crossing.length; p++) {
        const {normal, constant} = crossing[p];
        if (normal.x * x + normal.y * y + normal.z * z + constant < -radius) return false;
      }
      return true;
    };
    let i = 0, j = size - 1, low = Infinity, high = -1;
    while (i <= j) {
      if (inside(i)) { i++; continue; }
      while (i < j && !inside(j)) j--;
      if (i === j) break;
      swap(matrices, i, j, FLOATS);
      if (colors) swap(colors, i, j, 3);
      const record = records[i]; records[i] = records[j]; records[j] = record;
      low = Math.min(low, i); high = Math.max(high, j);
      i++; j--;
    }
    mesh.count = i;
    if (high >= 0) {
      // Ranges add up until the buffer is uploaded (a frame that does not draw the pool leaves them pending).
      mesh.instanceMatrix.addUpdateRange(low * FLOATS, (high - low + 1) * FLOATS);
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) {
        mesh.instanceColor.addUpdateRange(low * 3, (high - low + 1) * 3);
        mesh.instanceColor.needsUpdate = true;
      }
    }
  }
}

export function createInstancePools({scene}) {
  const group = new THREE.Group();
  group.name = 'Pooled instances';
  group.matrixAutoUpdate = false;
  scene.add(group);
  const pools = new Map();
  const byTile = new Map();
  const clip = new THREE.Matrix4(), frustum = new THREE.Frustum();
  const self = {
    scene, group, enabled: true,
    // Register the slots below `root` (a tile's group) of the tile `key`. `level`: 'leaf' or 'parent'.
    // `origin`: the translation that turns the slot's matrices into scene coordinates.
    attach(key, root, level, origin) {
      const slots = [];
      root.traverse(object => { if (object.isPooledSlot && !object.tileKey) slots.push(object); });
      for (const slot of slots) {
        slot.tileKey = key;
        slot.level = level;
        slot.origin = slot.spec.origin ?? origin;
        slot.local = localMesh(slot);
        slot.add(slot.local);
        const id = [level, slot.spec.poolKey ?? slot.name, slot.spec.geometry.uuid, slot.spec.material.uuid, slot.spec.receiveShadow, Boolean(slot.spec.colors)].join('|');
        let pool = pools.get(id);
        if (!pool) pools.set(id, pool = new Pool(self, id, slot.spec, level));
        pool.slots.push(slot);
        pool.flags.push(false);
        pool.dirty = true;
        slot.pool = pool;
      }
      if (slots.length) byTile.set(key, slots);
      return slots.length;
    },
    // The tile is unloaded: its instances leave their pools. (The tile's own dispose frees the dormant meshes.)
    detach(key) {
      const slots = byTile.get(key);
      if (!slots) return 0;
      byTile.delete(key);
      for (const slot of slots) {
        const pool = slot.pool, at = pool.slots.indexOf(slot);
        if (at >= 0) { pool.slots.splice(at, 1); pool.flags.splice(at, 1); }
        pool.dirty = true;
        slot.pool = null;
        slot.tileKey = null;
        slot.local = null;
      }
      return slots.length;
    },
    // A tile starts or ends its cross-fade: its instances draw from their own meshes (fade twin materials) while it fades.
    setFading(key, on) {
      for (const slot of byTile.get(key) ?? []) {
        if (slot.fading === on) continue;
        slot.fading = on;
        slot.pool.dirty = true;
        if (on) wake(slot); else sleep(slot);
      }
    },
    // Draw every slot from its own mesh (false) or from the pools (true, the default), whatever the tiles do. For
    // A/B pictures and bisecting: both draw the same instances.
    setEnabled(on) {
      self.enabled = Boolean(on);
      for (const slots of byTile.values()) for (const slot of slots) {
        slot.pool.dirty = true;
        if (slot.fading) continue;
        if (self.enabled) sleep(slot); else wake(slot);
      }
    },
    // Before each main pass (scene.onBeforeRender): rebuild changed pools, then cull.
    update(camera) {
      let culling = false;
      for (const pool of pools.values()) { pool.refresh(); culling ||= pool.cull && pool.mesh; }
      if (culling) {
        clip.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
        frustum.setFromProjectionMatrix(clip);
        for (const pool of pools.values()) if (pool.cull) pool.frustumCull(clip, frustum);
      }
      for (const [id, pool] of pools) if (!pool.slots.length && !pool.mesh) pools.delete(id);
    },
    // Pool meshes that are drawn now, for picking: `level` 'leaf' or 'parent', `lamps` true for lamp pools.
    meshes(level = null, {lamps = false} = {}) {
      const found = [];
      for (const pool of pools.values()) {
        if (!pool.mesh || (level && pool.level !== level) || pool.cull !== lamps) continue;
        found.push(pool.mesh);
      }
      return found;
    },
    // Counts for tests and the perf report: slots registered, instances drawn from pools, meshes alive.
    stats() {
      let slots = 0, instances = 0, meshes = 0, registered = 0;
      for (const pool of pools.values()) {
        slots += pool.slots.length;
        for (const slot of pool.slots) registered += slot.count;
        instances += pool.size;
        if (pool.mesh) meshes++;
      }
      return {pools: pools.size, slots, registered, instances, meshes, tiles: byTile.size};
    },
    dispose() {
      for (const pool of pools.values()) pool.release();
      pools.clear();
      byTile.clear();
      group.removeFromParent();
    },
  };
  return self;
}
