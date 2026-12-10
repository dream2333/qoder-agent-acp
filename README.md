# T3 Code ACP v2 terminal ordering repro

The recording shows a real Bash command run by Qoder CLI 1.1.109 via qoder-agent-acp (`e4d6e1b`) in T3 Code `0.1.16-nightly.20261210.6004`. The forwarding wrapper delays a tool update that links to a terminal until immediately after that terminal's first update. It passes through Qoder's command and output unchanged.

1. Build qoder-agent-acp at `e4d6e1b`.
2. Keep the two scripts in the same directory and make `qoder-terminal-first` executable.
3. In T3 Code, add the script as a local ACP command. Set `QODER_ACP_BIN` to the absolute path of the built adapter's `bin/qoder-agent-acp`. Set `QODERCLI_PATH` to an authenticated Qoder CLI 1.1.109 executable if it is not the CLI on your PATH. The wrapper requires Python 3.
4. In a new thread with that provider, ask for one Bash tool call:

   ```sh
   printf 'QODER-ACP-1\n'; sleep 8; printf 'QODER-ACP-2\n'
   ```

5. Expand the tool activity and both command rows. One row has output and the other says **No output**.

The duplicate was observed with terminal-first delivery in this controlled test. The ordinary Qoder runs used for comparison delivered the reference first and displayed one row.
