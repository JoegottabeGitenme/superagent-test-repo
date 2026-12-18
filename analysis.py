"""Compare the numlab methods with SciPy on a few test problems."""
import numpy as np

from numlab.integrate import reference, simpson, trapezoid
from numlab.roots import bisect, newton, reference_root


def root_report() -> None:
    f = lambda x: np.cos(x) - x
    df = lambda x: -np.sin(x) - 1.0
    exact = reference_root(f, 0.0, 1.0)
    for name, x in (("bisect", bisect(f, 0.0, 1.0)), ("newton", newton(f, df, 0.5))):
        print(f"{name:<8} {x:.12f}  error {abs(x - exact):.2e}")


def integral_report() -> None:
    g = lambda x: np.exp(-x**2)
    ref, est = reference(g, 0.0, 2.0)
    print(f"quad     {ref:.12f}  (scipy error estimate {est:.1e})")
    for n in (4, 16, 64, 256):
        approx = trapezoid(g, 0.0, 2.0, n)
        simpson_approx = simpson(g, 0.0, 2.0, n)
        print(f"trap n={n:<4} {approx:.12f}  error {abs(approx - ref):.2e}")
        print(
            f"simpson n={n:<4} {simpson_approx:.12f}  error {abs(simpson_approx - ref):.2e}"
        )


if __name__ == "__main__":
    root_report()
    integral_report()
