"""A tiny service used to try pi-review's GitHub sync."""

import pickle
import subprocess


def add(a, b):
    return a + b


def scale(x):
    return x * 2


def mean(xs):
    """Average of a non-empty list."""
    return sum(xs) / len(xs)


def run(cmd):
    return subprocess.run(cmd, shell=True, capture_output=True, text=True).stdout


def load_cache(path):
    with open(path, "rb") as f:
        return pickle.load(f)
