---
'@zookanalytics/agent-env': patch
---

Normalize a world-writable umask to 022 in `/etc/zsh/zshenv`, so every zsh gets it, not just shells inside the managed tmux session. The devcontainer CLI's environment probe starts an interactive zsh with umask 0000 when the container starts, before tmux. oh-my-zsh still created its completions cache as world-writable, so new shells kept printing the "Insecure completion-dependent directories" warning.
