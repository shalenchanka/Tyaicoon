import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {createInstancePools, PooledSlot} from '../src/instance-pool.js';

// A fictional city: tiles are groups at (x, 0, z) holding slots of two kinds ("post" furniture in tile-local
// coordinates, and "lamp" parts in scene coordinates that cull per instance).
const post = new THREE.BoxGeometry(1, 1, 1), postMaterial = new THREE.MeshStandardMaterial();
const lampShape = new THREE.SphereGeometry(1), lampMaterial = new THREE.MeshBasicMaterial();
const flat = (xs, y = 0) => Float32Array.from(xs.flatMap(([x, z]) => new THREE.Matrix4().makeTranslation(x, y, z).toArray()));

function tile(scene, {x = 0, z = 0, posts = [], lamps = [], name = `tile ${x},${z}`}) {
  const group = new THREE.Group();
  group.name = name;
  group.position.set(x, 0, z);
  group.updateMatrix();
  group.updateMatrixWorld(true);
  const street = new THREE.Group();
  group.add(street);
  if (posts.length) street.add(new PooledSlot({name: 'post', geometry: post, material: postMaterial, matrices: flat(posts), colors: null,
    records: posts.map(([px, pz]) => ({post: [x + px, z + pz]})), receiveShadow: true}));
  if (lamps.length) {
    const slot = new PooledSlot({name: 'Lighting lens', geometry: lampShape, material: lampMaterial, matrices: flat(lamps.map(([lx, lz]) => [lx, lz])),
      colors: Float32Array.from(lamps.flatMap((_, i) => [i / 16, 0, 0])), records: lamps.map(([lx, lz]) => ({lamp: [lx, lz]})),
      receiveShadow: false, cull: true, origin: [0, 0, 0]});
    slot.position.copy(group.position).negate();
    slot.updateMatrix();
    slot.matrixAutoUpdate = false;
    group.add(slot);
  }
  scene.add(group);
  return group;
}

function setup() {
  const scene = new THREE.Scene();
  const pools = createInstancePools({scene});
  const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 1000);
  camera.position.set(0, 50, 0);
  camera.lookAt(0, 0, 0);
  camera.updateMatrixWorld();
  const frame = () => { scene.updateMatrixWorld(true); camera.updateMatrixWorld(); pools.update(camera); };
  return {scene, pools, camera, frame};
}
const key = group => group.name;
const places = mesh => Array.from({length: mesh.count}, (_, i) => {
  const m = new THREE.Matrix4(); mesh.getMatrixAt(i, m);
  return [m.elements[12], m.elements[14]];
}).sort((a, b) => a[0] - b[0] || a[1] - b[1]);

test('tiles append their instances to one mesh per kind, in scene coordinates, with their records', () => {
  const {scene, pools, frame} = setup();
  const a = tile(scene, {x: 0, z: 0, posts: [[1, 2], [3, 4]]});
  const b = tile(scene, {x: 100, z: 0, posts: [[5, 6]]});
  assert.equal(pools.attach(key(a), a, 'leaf', [0, 0, 0]), 1);
  assert.equal(pools.attach(key(b), b, 'leaf', [100, 0, 0]), 1);
  frame();
  const [mesh, ...rest] = pools.meshes('leaf');
  assert.equal(rest.length, 0);
  assert.equal(mesh.count, 3);
  assert.deepEqual(places(mesh), [[1, 2], [3, 4], [105, 6]]);
  // A hit on instance i names that instance's own record, whichever tile it came from.
  const records = Array.from({length: 3}, (_, i) => mesh.userData.featureAt({instanceId: i}).post.join());
  assert.deepEqual(records.sort(), ['1,2', '105,6', '3,4']);
  assert.deepEqual(pools.stats(), {pools: 1, slots: 2, registered: 3, instances: 3, meshes: 1, tiles: 2});
});

test('releasing a tile removes exactly its instances, and the freed room is reused', () => {
  const {scene, pools, frame} = setup();
  const tiles = [0, 1, 2, 3].map(i => tile(scene, {x: 10 * i, posts: [[1, 0], [2, 0]]}));
  tiles.forEach((t, i) => pools.attach(key(t), t, 'leaf', [10 * i, 0, 0]));
  frame();
  const mesh = pools.meshes('leaf')[0];
  assert.equal(mesh.count, 8);
  pools.detach(key(tiles[1]));
  frame();
  assert.equal(mesh.count, 6);
  assert.deepEqual(places(mesh).map(p => p[0]), [1, 2, 21, 22, 31, 32]);
  // A new tile takes the place without growing the mesh.
  const again = tile(scene, {x: 500, posts: [[1, 0], [2, 0], [3, 0]], name: 'again'});
  pools.attach('again', again, 'leaf', [500, 0, 0]);
  frame();
  assert.equal(pools.meshes('leaf')[0], mesh);
  assert.equal(mesh.count, 9);
  assert.equal(pools.stats().registered, 9);
});

test('no leak: after every tile is released the pools hold nothing and drop their meshes', () => {
  const {scene, pools, frame} = setup();
  const start = pools.stats();
  for (let round = 0; round < 5; round++) {
    const groups = Array.from({length: 7}, (_, i) => tile(scene, {x: 20 * i, z: round, posts: [[1, 1], [2, 2]], lamps: [[20 * i, 3], [20 * i + 1, 3]], name: `r${round}t${i}`}));
    groups.forEach(g => pools.attach(g.name, g, 'leaf', g.position.toArray()));
    frame();
    assert.equal(pools.stats().registered, 7 * 4);
    for (const g of groups) { pools.detach(g.name); g.removeFromParent(); }
    frame();
  }
  assert.deepEqual(pools.stats(), start);
  assert.equal(pools.group.children.length, 0, 'no mesh stays in the scene');
});

test('a slot draws only while its tile and every ancestor are visible', () => {
  const {scene, pools, frame} = setup();
  const a = tile(scene, {posts: [[1, 0]]}), b = tile(scene, {x: 50, posts: [[1, 0], [2, 0]]});
  pools.attach(key(a), a, 'leaf', [0, 0, 0]);
  pools.attach(key(b), b, 'leaf', [50, 0, 0]);
  frame();
  const mesh = pools.meshes('leaf')[0];
  assert.equal(mesh.count, 3);
  b.visible = false;                      // the tile's group (HLOD display)
  frame();
  assert.equal(mesh.count, 1);
  b.visible = true;
  b.children[0].visible = false;          // the street space (intro gate)
  frame();
  assert.equal(mesh.count, 1);
  b.children[0].visible = true;
  b.children[0].children[0].visible = false;  // one kind (street blind, stop names)
  frame();
  assert.equal(mesh.count, 1);
  b.children[0].children[0].visible = true;
  frame();
  assert.equal(mesh.count, 3);
  scene.remove(b);                        // unloaded without being released yet: not drawn
  frame();
  assert.equal(mesh.count, 1);
});

test('a cross-fading tile draws from its own meshes and rejoins the pool afterwards', () => {
  const {scene, pools, frame} = setup();
  const a = tile(scene, {posts: [[1, 0]]}), b = tile(scene, {x: 50, posts: [[1, 0], [2, 0]]});
  pools.attach(key(a), a, 'leaf', [0, 0, 0]);
  pools.attach(key(b), b, 'leaf', [50, 0, 0]);
  frame();
  const mesh = pools.meshes('leaf')[0];
  const [slot] = b.children[0].children;
  const local = slot.children[0];
  assert.equal(local.visible, false, 'dormant before the fade');
  assert.equal(local.count, 0);
  pools.setFading(key(b), true);
  frame();
  assert.equal(mesh.count, 1, 'the fading tile left the pool');
  assert.equal(local.visible, true);
  assert.equal(local.count, 2);
  assert.deepEqual(places(local), [[1, 0], [2, 0]], 'tile-local frame, as the per-tile mesh');
  assert.equal(local.userData.featureAt({instanceId: 1}).post.join(), '52,0');
  pools.setFading(key(b), false);
  frame();
  assert.equal(mesh.count, 3);
  assert.equal(local.visible, false);
  assert.equal(local.count, 0);
});

test('leaf and parent instances stay in separate pools', () => {
  const {scene, pools, frame} = setup();
  const a = tile(scene, {posts: [[1, 0]]}), p = tile(scene, {x: 50, posts: [[1, 0]]});
  pools.attach(key(a), a, 'leaf', [0, 0, 0]);
  pools.attach(key(p), p, 'parent', [50, 0, 0]);
  frame();
  assert.equal(pools.meshes('leaf').length, 1);
  assert.equal(pools.meshes('parent').length, 1);
  assert.notEqual(pools.meshes('leaf')[0], pools.meshes('parent')[0]);
  assert.equal(pools.meshes('leaf')[0].count + pools.meshes('parent')[0].count, 2);
});

test('lamp pools draw only the instances in view, with their own records and colours', () => {
  const {scene, pools} = setup();
  const lamps = Array.from({length: 40}, (_, i) => [4 * i - 80, -20]);
  const a = tile(scene, {x: 7, lamps});
  pools.attach(key(a), a, 'leaf', [7, 0, 0]);
  const ortho = new THREE.OrthographicCamera(-12, 12, 10, -10, 1, 200);
  ortho.position.set(0, 50, -20);
  ortho.lookAt(0, 0, -20);
  const tint = new THREE.Color(), matrix = new THREE.Matrix4();
  for (const x of [0, 30, -60, 400, 0]) {
    ortho.position.x = x;
    ortho.updateMatrixWorld();
    scene.updateMatrixWorld(true);
    pools.update(ortho);
    const [mesh] = pools.meshes(null, {lamps: true});
    const seen = new Set();
    for (let i = 0; i < mesh.count; i++) {
      mesh.getMatrixAt(i, matrix);
      mesh.getColorAt(i, tint);
      const record = mesh.userData.featureAt({instanceId: i});
      assert.equal(matrix.elements[12], record.lamp[0]);
      const id = (record.lamp[0] + 80) / 4;
      assert.equal(tint.r, Math.fround(id / 16), 'each lamp keeps its own colour through the partition');
      seen.add(id);
    }
    const expected = new Set(lamps.map((_, i) => i).filter(i => Math.abs(4 * i - 80 - x) <= 13.1));
    for (const id of expected) assert.ok(seen.has(id), `lamp ${id} in view at x=${x}`);
    assert.ok(seen.size <= expected.size + 3, 'few extra, margin only');
  }
});

test('switching the pools off draws every instance from the slots\' own meshes, on again from the pools', () => {
  const {scene, pools, frame} = setup();
  const a = tile(scene, {posts: [[1, 0]]}), b = tile(scene, {x: 50, posts: [[1, 0], [2, 0]]});
  pools.attach(key(a), a, 'leaf', [0, 0, 0]);
  pools.attach(key(b), b, 'leaf', [50, 0, 0]);
  frame();
  const mesh = pools.meshes('leaf')[0];
  pools.setEnabled(false);
  frame();
  assert.equal(mesh.count, 0);
  const locals = [a, b].map(g => g.children[0].children[0].children[0]);
  assert.deepEqual(locals.map(m => [m.visible, m.count]), [[true, 1], [true, 2]]);
  pools.setEnabled(true);
  frame();
  assert.equal(mesh.count, 3);
  assert.deepEqual(locals.map(m => [m.visible, m.count]), [[false, 0], [false, 0]]);
});

// What WebGLAttributes does with an attribute that was flagged: copy its update ranges (or all of it) to the GPU copy.
function upload(attribute, gpu) {
  const ranges = attribute.updateRanges;
  if (!ranges.length) gpu.set(attribute.array);
  else for (const {start, count} of ranges) gpu.set(attribute.array.subarray(start, start + count), start);
  attribute.clearUpdateRanges();
}

test('lamp culling in frames that do not upload keeps every changed range pending, so the GPU copy follows', () => {
  const {scene, pools} = setup();
  const lamps = Array.from({length: 60}, (_, i) => [4 * i - 120, -20]);
  const a = tile(scene, {lamps});
  pools.attach(key(a), a, 'leaf', [0, 0, 0]);
  const ortho = new THREE.OrthographicCamera(-12, 12, 10, -10, 1, 200);
  ortho.position.set(0, 50, -20);
  ortho.lookAt(0, 0, -20);
  const view = x => { ortho.position.x = x; ortho.updateMatrixWorld(); scene.updateMatrixWorld(true); pools.update(ortho); };
  view(0);
  const [mesh] = pools.meshes(null, {lamps: true});
  const gpuMatrices = new Float32Array(mesh.instanceMatrix.array.length), gpuColors = new Float32Array(mesh.instanceColor.array.length);
  upload(mesh.instanceMatrix, gpuMatrices);
  upload(mesh.instanceColor, gpuColors);
  // Three frames in which the pool is not drawn (for instance culled by its bounding sphere), then one that draws it.
  for (const x of [-80, 90, -30]) view(x);
  view(25);
  upload(mesh.instanceMatrix, gpuMatrices);
  upload(mesh.instanceColor, gpuColors);
  assert.deepEqual(gpuMatrices.slice(0, 60 * 16), mesh.instanceMatrix.array.slice(0, 60 * 16), 'matrices on the GPU copy');
  assert.deepEqual(gpuColors.slice(0, 60 * 3), mesh.instanceColor.array.slice(0, 60 * 3), 'colours on the GPU copy');
  assert.ok(mesh.count > 0 && mesh.count < 60);
});
