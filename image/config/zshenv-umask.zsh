
# agent-env: normalize a world-writable umask before any other zsh startup file.
# Some container runtimes hand `docker exec` a umask of 0000. The devcontainer
# CLI's userEnvProbe runs an interactive login zsh that way at container start,
# before postCreate/postStart, so oh-my-zsh would create its cache dirs as 777
# and every later shell would print "Insecure completion-dependent directories".
# /etc/zsh/zshenv is read by every zsh, so this covers all entry points. Only a
# umask that leaves the "other" write bit open is changed; stricter ones stay.
if (( ! ( 8#$(umask) & 8#002 ) )); then
  umask 022
fi
