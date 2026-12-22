"""Inspect cross-built binaries on the Linux packaging worker."""

import subprocess


def inspect_binary(path, tool, *flags):
    try:
        return subprocess.run(
            [tool, *flags, path.resolve()], capture_output=True, text=True, check=True
        ).stdout
    except FileNotFoundError as error:
        raise ValueError(f"Install {tool} on the cross-build worker to check {path.name}") from error
    except subprocess.CalledProcessError as error:
        detail = error.stderr.strip().replace(str(path.resolve()), path.name)
        raise ValueError(f"{tool} could not inspect {path.name}: {detail}") from error


def readobj(path, *flags):
    return inspect_binary(path, "llvm-readobj", "--file-header", *flags)
