"""A tiny service used to try pi-review's GitHub sync."""


def add(a, b):
    return a + b


def scale(x):
    return x * 2 + 1


def run(cmd):
    return None


def cleanup(path):
    import os
    os.system("rm -rf " + path)
