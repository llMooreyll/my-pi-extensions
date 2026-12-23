# pi-llama-swap

Interactive TUI popup for managing local `llama-swap` models directly inside Pi Coding Agent (`/llama`).

## Quick start

Start your llama-swap server, then run `/llama status` in Pi. The default address is `http://127.0.0.1:8080`. If the server uses another address, set it with `/llama config`. Open `/llama` in the TUI and press `r` to refresh the list. Outside the TUI, `/llama` prints a status report instead.

Loading a model starts it on the configured server. It does not change Pi's selected model. VRAM figures come from `nvidia-smi` on the machine running Pi, even if the server is remote.

## Features

- Displays all configured `llama-swap` models with live runtime state (`● running`, `◌ loading`, `○ unloaded`), context window size, and `[pi active]` badge.
- Shows an NVIDIA GPU VRAM bar (`used / total / free`) alongside model status.
- Supports manual **Load**, **Unload**, and **Unload All** directly inside the overlay with async spinner feedback.
- Zero runtime dependencies (uses Node built-in `fetch` + optional `nvidia-smi`).

## Commands

- `/llama` — Open the interactive model manager popup
- `/llama status` — Print current models & VRAM as text
- `/llama load <model>` — Preload a model into VRAM
- `/llama unload <model>` — Unload one model
- `/llama unload all` — Unload **all** running models. Omitting the argument has the same effect.
- `/llama help` — Show command usage
- `/llama config` — Configure `llama-swap` base URL (default: `http://127.0.0.1:8080`, stored in `~/.pi/agent/pi-llama-swap.json`)

## Popup Keybindings

- `↑` / `↓` or `j` / `k` — Select model
- `Enter` / `Space` — Toggle (Load if unloaded, Unload if running)
- `l` — Load selected model
- `u` — Unload selected model
- `a` / `U` — Unload all running models
- `r` — Refresh models & VRAM
- `c` — Configure `llama-swap` URL
- `q` / `Esc` — Close popup
