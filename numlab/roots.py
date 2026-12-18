"""Root finding for scalar functions."""
from collections.abc import Callable

import numpy as np
from scipy import optimize

Func = Callable[[float], float]


def bisect(f: Func, a: float, b: float, tol: float = 1e-10) -> float:
    """Find a root of f in [a, b] by bisection. f(a) and f(b) must differ in sign."""
    fa, fb = f(a), f(b)
    if np.sign(fa) == np.sign(fb):
        raise ValueError("f(a) and f(b) must have opposite signs")
    while b - a > tol:
        m = 0.5 * (a + b)
        fm = f(m)
        if np.sign(fm) == np.sign(fa):
            a, fa = m, fm
        else:
            b = m
    return 0.5 * (a + b)


def newton(
    f: Func, df: Func, x0: float, tol: float = 1e-12, max_iter: int = 100
) -> float:
    """Newton's method from x0, using the derivative df."""
    x = x0
    for _ in range(max_iter):
        step = f(x) / df(x)
        x -= step
        if abs(step) < tol:
            return x
    raise RuntimeError(
        f"newton did not converge within {max_iter} iterations (last x={x!r})"
    )


def reference_root(f: Func, a: float, b: float) -> float:
    """SciPy's Brent method, used to check the solvers above."""
    return optimize.brentq(f, a, b)
