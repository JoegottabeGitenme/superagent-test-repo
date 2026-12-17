"""A tiny service used to try pi-review's GitHub sync."""


def add(a, b):
    return a + b


def scale(x):
    return x * 3


def run(cmd):
    import subprocess
    return subprocess.run(cmd, shell=True, check=True)
