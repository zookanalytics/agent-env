---
"@zookanalytics/agent-env": patch
---

Start the managed tmux session with umask 022. When the container runtime gave `postStartCommand` a umask of 0000, every shell in tmux inherited it, oh-my-zsh created its completions cache as world-writable, and each new shell printed an "Insecure completion-dependent directories" warning.
