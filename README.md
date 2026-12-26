# JTECH Gaming Arena

Static, responsive gaming discovery site. No package install is needed. From the project root, run `python -m http.server 4173`, then open `http://localhost:4173/outputs/`.

On Windows, double-click `Start-JTECH-Preview.bat` to start a local HTTP server and open SilentDepth directly. Keep the server window open while playing; close it to stop the server.

## Add your game assets

Edit `games.js` and replace each `thumb`, `cover`, `videoUrl`, and `screenshots` placeholder with the URL for your uploaded assets. SilentDepth’s supplied MP4 is included at `assets/silentdepth-preview.mp4` and appears as a controlled preview on its details page. Other games show a clear preview placeholder until an MP4 URL is set.

Keep `webgl: null` until the game's Unity WebGL build is hosted. Then provide its own paths, since builds can use different filenames:

```js
webgl: {
  loaderUrl: 'https://cdn.example.com/games/my-game/Build/MyGame.loader.js',
  dataUrl: 'https://cdn.example.com/games/my-game/Build/MyGame.data',
  frameworkUrl: 'https://cdn.example.com/games/my-game/Build/MyGame.framework.js',
  codeUrl: 'https://cdn.example.com/games/my-game/Build/MyGame.wasm',
  streamingAssetsUrl: 'https://cdn.example.com/games/my-game/StreamingAssets',
  companyName: 'JTECH',
  productVersion: '1.0'
}
```

SilentDepth's supplied build is extracted to the project-level `webgl-builds/SilentDepth/` directory, separate from this `outputs/` website folder. Its per-game `baseUrl` currently points there for local testing. For deployment, upload that folder to external storage and change `webgl.baseUrl` in `games.js` to its hosted URL. The host must serve Unity files with compatible MIME types and permit cross-origin requests from the website origin. Each Unity filename is configured individually. Only the selected game's Unity loader is requested on its gameplay page.

The initial ten entries are realistic discovery placeholders. Their current images are remote Unsplash URLs; no game builds or videos are implied to exist. The site disables play actions until the complete per-game WebGL URL set is present. “My library” is stored in browser local storage.
