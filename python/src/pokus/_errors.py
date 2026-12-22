class NodeError(Exception):
    """A node's script broke a rule of ``pk``. The message says which, and how to fix it."""


# Tracebacks name it as scripts can catch it, `pokus.NodeError`.
NodeError.__module__ = "pokus"
