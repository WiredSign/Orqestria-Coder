/** Official game foundation sources checked on 2026-10-26; translated guidance lives in catalog-foundations. */
export const GAME_REPOSITORIES = {
  "godot": {
    "name": "Godot",
    "url": "https://github.com/godotengine/godot",
    "kind": "reference",
    "sources": [
      "https://github.com/godotengine/godot",
      "https://github.com/godotengine/godot/blob/master/LICENSE.txt",
      "https://github.com/godotengine/godot/blob/master/README.md"
    ],
    "collectionId": "game-engines"
  },
  "babylonjs": {
    "name": "Babylon.js",
    "url": "https://github.com/BabylonJS/Babylon.js",
    "kind": "reference",
    "sources": [
      "https://github.com/BabylonJS/Babylon.js",
      "https://github.com/BabylonJS/Babylon.js/blob/master/license.md",
      "https://github.com/BabylonJS/Babylon.js/blob/master/readme.md"
    ],
    "collectionId": "game-web"
  },
  "phaser": {
    "name": "Phaser",
    "url": "https://github.com/phaserjs/phaser",
    "kind": "reference",
    "sources": [
      "https://github.com/phaserjs/phaser",
      "https://github.com/phaserjs/phaser/blob/master/LICENSE.md",
      "https://github.com/phaserjs/phaser/blob/master/README.md"
    ],
    "collectionId": "game-web"
  },
  "threejs": {
    "name": "Three.js",
    "url": "https://github.com/mrdoob/three.js",
    "kind": "reference",
    "sources": [
      "https://github.com/mrdoob/three.js",
      "https://github.com/mrdoob/three.js/blob/dev/LICENSE",
      "https://github.com/mrdoob/three.js/blob/dev/README.md"
    ],
    "collectionId": "game-web"
  },
  "raylib": {
    "name": "raylib",
    "url": "https://github.com/raysan5/raylib",
    "kind": "reference",
    "sources": [
      "https://github.com/raysan5/raylib",
      "https://github.com/raysan5/raylib/blob/master/LICENSE",
      "https://github.com/raysan5/raylib/blob/master/README.md"
    ],
    "collectionId": "game-engines"
  },
  "colyseus": {
    "name": "Colyseus",
    "url": "https://github.com/colyseus/colyseus",
    "kind": "reference",
    "sources": [
      "https://github.com/colyseus/colyseus",
      "https://github.com/colyseus/colyseus/blob/master/LICENSE",
      "https://github.com/colyseus/colyseus/blob/master/README.md"
    ],
    "collectionId": "game-multiplayer"
  },
  "rapier": {
    "name": "Rapier",
    "url": "https://github.com/dimforge/rapier",
    "kind": "reference",
    "sources": [
      "https://github.com/dimforge/rapier",
      "https://github.com/dimforge/rapier/blob/master/LICENSE",
      "https://github.com/dimforge/rapier/blob/master/README.md"
    ],
    "collectionId": "game-physics"
  },
  "bevy": {
    "name": "Bevy",
    "url": "https://github.com/bevyengine/bevy",
    "kind": "reference",
    "sources": [
      "https://github.com/bevyengine/bevy",
      "https://github.com/bevyengine/bevy/blob/main/LICENSE-APACHE",
      "https://github.com/bevyengine/bevy/blob/main/LICENSE-MIT",
      "https://github.com/bevyengine/bevy/blob/main/README.md"
    ],
    "collectionId": "game-engines"
  },
  "libgdx": {
    "name": "libGDX",
    "url": "https://github.com/libgdx/libgdx",
    "kind": "reference",
    "sources": [
      "https://github.com/libgdx/libgdx",
      "https://github.com/libgdx/libgdx/blob/master/LICENSE",
      "https://github.com/libgdx/libgdx/blob/master/README.md"
    ],
    "collectionId": "game-engines"
  },
  "playcanvas": {
    "name": "PlayCanvas Engine",
    "url": "https://github.com/playcanvas/engine",
    "kind": "reference",
    "sources": [
      "https://github.com/playcanvas/engine",
      "https://github.com/playcanvas/engine/blob/main/LICENSE",
      "https://github.com/playcanvas/engine/blob/main/README.md"
    ],
    "collectionId": "game-web"
  },
  "monogame": {
    "name": "MonoGame",
    "url": "https://github.com/MonoGame/MonoGame",
    "kind": "reference",
    "sources": [
      "https://github.com/MonoGame/MonoGame",
      "https://github.com/MonoGame/MonoGame/blob/develop/LICENSE.txt",
      "https://github.com/MonoGame/MonoGame/blob/develop/README.md"
    ],
    "collectionId": "game-engines"
  },
  "nakama": {
    "name": "Nakama",
    "url": "https://github.com/heroiclabs/nakama",
    "kind": "reference",
    "sources": [
      "https://github.com/heroiclabs/nakama",
      "https://github.com/heroiclabs/nakama/blob/master/LICENSE",
      "https://github.com/heroiclabs/nakama/blob/master/README.md"
    ],
    "collectionId": "game-multiplayer"
  },
  "love": {
    "name": "LÖVE",
    "url": "https://github.com/love2d/love",
    "kind": "reference",
    "sources": [
      "https://github.com/love2d/love",
      "https://github.com/love2d/love/blob/main/license.txt",
      "https://github.com/love2d/love/blob/main/readme.md"
    ],
    "collectionId": "game-engines"
  },
  "stride": {
    "name": "Stride",
    "url": "https://github.com/stride3d/stride",
    "kind": "reference",
    "sources": [
      "https://github.com/stride3d/stride",
      "https://github.com/stride3d/stride/blob/master/LICENSE.md",
      "https://github.com/stride3d/stride/blob/master/README.md"
    ],
    "collectionId": "game-engines"
  }
} as const;

export const GAME_PROJECT_FOUNDATIONS = (Object.keys(GAME_REPOSITORIES) as Array<keyof typeof GAME_REPOSITORIES>).map((id) => ({
  id: `game-${id}`,
  focus: 'game' as const,
  collectionId: GAME_REPOSITORIES[id].collectionId,
  checkedAt: '2026-10-26',
  agents: ['Max', 'Jett', 'Lumi', 'Soren', 'Niko', 'Vega', 'Riff', 'Tessa', 'Orion', 'Atlas', 'Maya', 'Cleo'] as const,
  repositoryIds: [id],
}));
