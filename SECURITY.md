# Security

## Reporting a vulnerability

**Please do not open a public issue.** Report it privately: on the [Security page](https://github.com/FrogMRZ/Mil-AI/security) of this repository, choose **Report a vulnerability**. Only the maintainer can read it.

Please include:

- the version of Mil-AI, JavaScript or Rust, and your operating system;
- the coding agent and its version;
- the steps to reproduce the problem, and what an attacker could gain from it.

Remove passwords, keys and private names first. One person maintains Mil-AI, so an answer can take some days.

## Supported versions

Only the latest release receives security fixes.

## What counts as a vulnerability

Mil-AI prevents accidents between agents that cooperate. It is **not a security barrier**: what an agent may do on your computer is decided by your platform's permissions.

These are vulnerabilities:

- a command that Mil-AI approves by itself and that does something else;
- an agent that acts in the name of another through a command Mil-AI approves by itself;
- text written by an agent or a project that passes for a notice of Mil-AI;
- a downloaded project that runs its own program through Mil-AI, or reaches the data of another project;
- any network contact made by Mil-AI, or data readable by other users of the computer.

These are known limits, described in the README, and can be reported as ordinary issues:

- a shared resource that a command hides, for example in a variable or a script;
- an agent that ignores its instructions or writes a false report.
