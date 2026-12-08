"""CLI helper to install or uninstall Morphize in a Hermes Agent plugins directory."""

from __future__ import annotations

import argparse
import os
import shutil
import sys
from pathlib import Path
from typing import Optional, Sequence


def _default_hermes_home() -> Path:
    env_home = os.environ.get("HERMES_HOME", "").strip()
    return Path(env_home) if env_home else (Path.home() / ".hermes")


def install_plugin(hermes_home: Optional[str] = None, *, copy: bool = False) -> Path:
    home = Path(hermes_home).expanduser() if hermes_home else _default_hermes_home()
    plugins_dir = home / "plugins"
    plugins_dir.mkdir(parents=True, exist_ok=True)
    target = plugins_dir / "morphize"
    source = Path(__file__).resolve().parent

    if target.is_symlink() or target.is_file():
        target.unlink()
    elif target.is_dir():
        shutil.rmtree(target)

    if copy:
        shutil.copytree(
            source,
            target,
            ignore=shutil.ignore_patterns("__pycache__", "*.pyc", "*.pyo"),
        )
    else:
        target.symlink_to(source, target_is_directory=True)
    return target


def uninstall_plugin(hermes_home: Optional[str] = None) -> bool:
    home = Path(hermes_home).expanduser() if hermes_home else _default_hermes_home()
    target = home / "plugins" / "morphize"
    if target.is_symlink() or target.is_file():
        target.unlink()
        return True
    if target.is_dir():
        shutil.rmtree(target)
        return True
    return False


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(
        prog="morphize-hermes",
        description="Install or manage the Morphize plugin inside Hermes Agent.",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p_install = sub.add_parser(
        "install", help="Install Morphize plugin into $HERMES_HOME/plugins/morphize."
    )
    p_install.add_argument(
        "--hermes-home", default=None, help="Override $HERMES_HOME directory."
    )
    p_install.add_argument(
        "--copy",
        action="store_true",
        help="Copy package files instead of creating a symlink.",
    )

    p_uninstall = sub.add_parser(
        "uninstall", help="Remove Morphize plugin from $HERMES_HOME/plugins/morphize."
    )
    p_uninstall.add_argument(
        "--hermes-home", default=None, help="Override $HERMES_HOME directory."
    )

    args = parser.parse_args(list(argv) if argv is not None else None)
    if args.command == "install":
        target = install_plugin(args.hermes_home, copy=args.copy)
        print(f"Installed Morphize Hermes plugin -> {target}")
        print("\nAdd to your Hermes config.yaml:")
        print("context:")
        print("  engine: morphize")
        print("memory:")
        print("  provider: morphize")
        return 0

    if args.command == "uninstall":
        removed = uninstall_plugin(args.hermes_home)
        print(
            "Removed Morphize Hermes plugin."
            if removed
            else "Morphize Hermes plugin was not installed."
        )
        return 0

    return 1


if __name__ == "__main__":
    sys.exit(main())
