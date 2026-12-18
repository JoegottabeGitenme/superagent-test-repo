# numlab
Tiny numerical-analysis fixture for the pi-review POC: root finding and
integration, checked against SciPy. `python analysis.py` prints a comparison;
`pytest` runs the checks (needs numpy, scipy and pytest).

Simpson's rule needs an even number of intervals.
