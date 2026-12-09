## Network: blocked sites → `pfetch` — [own]

This machine sits behind partial site blocking (RU). A direct fetch times out, gets RST, or
answers 403/451 on some domains — that is routing, not the site being down. `www.npmjs.com` is
one of them; `curl` there returns 403 while the same package loads fine through `pfetch`.

`pfetch` is in PATH (`~/bin/pfetch`, Git Bash). It tries direct first, then each HTTP/SOCKS
proxy from `~/.pfetch.conf`, and treats 403/429/451 as "blocked" and moves to the next route.

- **Never retry the same way.** A second identical fetch is the same route and the same
  refusal: run `pfetch <url>` instead, and say what you switched to. This is the same rule as
  `amd-loops`, applied to the network.
- `pfetch --text <url>` prints the page with tags stripped — prefer it for articles and docs,
  it is far cheaper in context than raw HTML.
- Extra curl arguments pass through after the URL: `pfetch <url> -H 'Accept: application/json'`.
- `pfetch --check` probes every route (exit IP, country, latency); `pfetch --via tun3 <url>`
  forces one; `pfetch --list` shows routes with credentials masked.
- **A 403 on every route is anti-bot, not geo-blocking** — say so instead of grinding proxies.
  If the Chrome tools are available, they are the honest next step.
- **Never print or copy the credentials** from `~/.pfetch.conf` into chat, a file, memory or a
  task board. Refer to the config path, never the literal string.
- For tools that need a proxy URL themselves (yt-dlp, pip, git), take the masked value from
  `pfetch --list` and reference the config file.
- From Node or Python on Windows call `pfetch.cmd`, not `pfetch`: bare `pfetch` fails with
  WinError 2 (CreateProcess has no shebang support) and `bash pfetch` lands in WSL. In Node use
  `pfetch.cmd` or `shell: true`.

The web tools of the agent (`fetch_content`, `web_search`) go direct. They accept an explicit
proxy argument, but it has to come from `~/.pfetch.conf` — never echo it. When a fetch fails
with a blocking status, `pfetch` is the route, not another attempt at the tool.
