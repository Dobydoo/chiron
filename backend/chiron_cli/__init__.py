"""Chiron package.

Compatibility: environment variables from before the Chiron rework
(``DEEPTUTOR_*``) are still honoured when the ``CHIRON_*`` name is not
set, so existing installs keep working unchanged.
"""

import os as _os

for _k, _v in list(_os.environ.items()):
    if _k.startswith("DEEPTUTOR_"):
        _os.environ.setdefault("CHIRON_" + _k[len("DEEPTUTOR_"):], _v)
del _os, _k, _v

"""
Chiron CLI
=============

Command-line interface for Chiron.
Supports: ``python -m chiron`` or the ``chiron`` entry point.
"""
