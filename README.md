# Table Tennis Online

A first-person, two-player table tennis game that runs in the browser. Everything is built in
code: the table, players and paddles are Three.js primitives, and every sound is synthesised
with the Web Audio API. There are no models, textures, images or audio files.

- Server-authoritative physics at 60 Hz: drag, Magnus effect from spin, and table, net and paddle
  contacts with friction.
- Full rules: serves and lets, games to 11 won by 2, serve every 2 points (every point at deuce),
  best of 5, end switches after each game and at 5 in the deciding game.
- Online play with prediction and lag compensation, reconnects within 30 s, and rematches.
- Works on desktop (mouse + keyboard) and on phones and tablets (touch).

## Run it locally

Needs Node.js 18 or newer.

```
npm install
npm start            # http://localhost:3000
npm test             # physics, rules and server tests
```

Open http://localhost:3000 in two browser windows (or two devices on your network). Click
**Create Match** in one, then open the shared link or type the code in the other. Both players
see "Ready?", a 3-2-1 countdown, and the match starts.

Other modes:
- `/?mode=hotseat`: a full match on one device. The view stays behind Player 1; whoever must hit next gets the controls.
- `/?mode=practice`: hitting practice with a ball feeder and a test-shot panel.
- `/?mode=cpu&level=easy|normal|hard`: play a match against the computer.

### Easy mode (default)

The mouse (or finger) moves the bat left and right only; its height is set automatically to
the incoming ball. No click is needed to hit: any clean touch of the bat sends the ball back
onto the other half. A quick upward mouse flick as the ball arrives hits
harder and deeper. Where the ball meets the bat sets the angle (left part of the bat: to the
left, right part: to the right), and moving the bat sideways at contact puts sidespin on, so
the ball curves that way. The Easy mode bat
is bigger (PADDLE.EASY_SCALE), so being roughly in line with the ball is enough; nothing moves
the bat sideways for you. Serves are one press and slow, and each
return in a rally is a little faster than the last. Turn Easy mode off in settings for the full
manual controls (pointer lock, click to swing, toss and strike serves).

## How to play

**Mouse and keyboard**
- Click the table to capture the mouse, then move it to place your paddle.
- Click or **Space** to swing. Hold **Shift** for a slice (backspin) or **Ctrl** for topspin.
- **W/S** or the scroll wheel open and close the paddle face.
- Serving: **Space** (or click) to toss the ball, then again to strike it.
- **P** pause, **Esc** release the mouse, **M** bounce marker, **H** controls, **O** settings.

**Touch**
- Drag anywhere to move the paddle.
- Flick up or press **SWING** to hit (flick down for a slice).
- Serving: tap to toss, tap again to strike.

**Tips:** the faint ring on the table shows where the incoming ball will land. Get your paddle to
where the ball will be after it bounces and swing as it arrives. Topspin lifts and dips the ball
onto the table; slice floats it low.

**Settings** (gear button, top right): bounce marker, return assist (helps your own returns land),
sound and volume, mouse/touch sensitivity, and camera height. They are saved in your browser.

## Deploy to Render (free)

1. Put this folder in a GitHub repository (the `node_modules` folder is ignored).
2. Sign in at https://render.com and choose **New → Web Service**, then connect the repository.
3. Use these settings:
   - Runtime: **Node**
   - Build command: `npm install`
   - Start command: `npm start`
   - Instance type: **Free**
4. Click **Create Web Service**. When the deploy finishes, open the `https://…onrender.com` URL
   and share it with a friend. (The blueprint uses the Singapore region; change `region:` in render.yaml for another.)

Notes:
- The server reads `PORT` from the environment, which Render sets automatically. No other
  configuration or database is needed.
- WebSockets work on Render's free tier.
- A free service sleeps after about 15 minutes without traffic. The first visit after that
  takes up to a minute while it wakes. The page shows "Connecting to server…" and keeps
  retrying on its own.
- Rooms live in memory, so a redeploy or restart ends any matches in progress.

**Other hosts:** Railway and Fly.io work the same way: a Node service, `npm install`, then
`npm start`, with the `PORT` they provide. `GET /healthz` returns `{ ok: true }` for health
checks.

Optional settings for testing: `TT_POINTS=3 TT_BEST_OF=3 npm start` plays short matches.

## How it works

```
server.js              Express static files + Socket.IO rooms, the 60 Hz match loop
shared/constants.js    Table, ball, paddle, physics and rule constants (regulation sizes)
shared/physics.js      Pure physics and rules, used by both the server and the browser
public/index.html      Page shell and menus
public/style.css
public/js/main.js      Screen flow, socket connection, mode selection
public/js/online.js    Online match client: prediction, interpolation, reconnects
public/js/scene.js     Three.js scene built from primitives
public/js/camera.js    Per-player camera; screen-to-world input mapping
public/js/input.js     Mouse, keyboard and touch input
public/js/sound.js     Web Audio synthesis
public/js/hud.js       Scoreboard, banners, overlays
public/js/settings.js  Settings panel
public/js/hotseat.js, practice.js, debug.js   Local modes and the test-shot tools
tests/                 node --test suites
```

- **World:** player A defends Z < 0 and player B defends Z > 0. The world is never mirrored. Each
  player's camera sits behind their own end, and input is mapped through that camera.
- **Server:** the server runs the match at 60 Hz and sends state at 30 Hz. It validates every
  input: positions are clamped to the legal area, paddle speed is capped, inputs are
  rate-limited, and out-of-order inputs are dropped.
- **Your paddle** is simulated locally from your input with the same code, so it has no delay.
- **The opponent's paddle** is drawn about 100 ms in the past, interpolated between server
  states.
- **A ball coming to you** is simulated locally a little ahead of the server, by your measured
  input delay. That way you hit the ball you see. Your hits and serves show at once, then blend
  softly into the server's result. Swings and serve strikes carry the time you saw, and the
  server applies them on that tick.
- **Latency:** the badge shows your round trip and turns red above 150 ms.
- **Reconnects:** if you refresh or lose the connection, your seat (side and score) is kept for
  30 s while the match pauses. After that, your opponent sees "Opponent left".

Socket events. Client to server: `createRoom`, `joinRoom`, `input`, `serveToss`, `serveHit`,
`pauseToggle`, `rematch`, `ping`, `leaveRoom`. Server to client: `roomState`, `matchStart`,
`state`, `pointScored`, `letServe`, `gameOver`, `matchOver`, `opponentLeft`,
`opponentReconnected`, `error`.

Free tools only: Node.js, Express, Socket.IO and Three.js (all MIT licensed).
