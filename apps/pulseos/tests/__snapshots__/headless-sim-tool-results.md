## sim_run (error)
Error: no sequence has been built in this session yet.

## seq_build
Built r1 (init, model): initial 2D GRE build; timing OK. Duration 640 ms, 320 blocks.
Timing check: OK (pypulseq check_timing found no errors).

## sim_summary (error)
Error: No simulation has run in this session yet. Call sim_run.

## sim_run
Simulation [[sim:r1/tubes]]: r1 (gre2d) on phantom tubes with fake 1, cpu, 64 ms.
Acquisition: 64 x 64 samples, FOV 200 x 200 mm; 64 repetitions simulated on a 64^2 grid, starting from full magnetisation (only the sequence's own dummy scans approach steady state).
Sequence at r1: TE 4.2 ms, TR 10 ms, flip_angle 15 deg, Ny 64, Nx 64.
Signal: peak 471; k-space centre line is ADC 32 (acquisition order), its peak 471.
Image magnitude: max 1.36, mean 0.1, no noise added.
Mean signal per tissue (brightest first, relative to the brightest): fat-like 0.971 (1), wm-like 0.633 (0.65), short-T2 0.536 (0.55), long-T2 0.464 (0.48), gm-like 0.365 (0.38), csf-like 0.16 (0.16).
Largest contrast: fat-like/csf-like = 6.07.

## seq_set_params
Built r2 (param, model): flip 15 -> 30 deg; timing OK. Duration 640 ms, 320 blocks.
Parameter changes: gre2d:param.flip_angle 15 -> 30 deg.
Roles: gre2d:excitation changed.
Timing check: OK (pypulseq check_timing found no errors).

## sim_run
Simulation [[sim:r2/tubes]]: r2 (gre2d) on phantom tubes with fake 1, cpu, 64 ms.
Acquisition: 64 x 64 samples, FOV 200 x 200 mm; 64 repetitions simulated on a 64^2 grid, starting from full magnetisation (only the sequence's own dummy scans approach steady state).
Sequence at r2: TE 4.2 ms, TR 10 ms, flip_angle 30 deg, Ny 64, Nx 64.
Signal: peak 362; k-space centre line is ADC 32 (acquisition order), its peak 362.
Image magnitude: max 1.05, mean 0.1, no noise added.
Mean signal per tissue (brightest first, relative to the brightest): fat-like 0.747 (1), wm-like 0.487 (0.65), short-T2 0.412 (0.55), long-T2 0.357 (0.48), gm-like 0.281 (0.38), csf-like 0.123 (0.16).
Largest contrast: fat-like/csf-like = 6.07.
Compared with r1 on the same phantom: fat-like 0.971 -> 0.747 (-23%), wm-like 0.633 -> 0.487 (-23%), short-T2 0.536 -> 0.412 (-23%), long-T2 0.464 -> 0.357 (-23%), gm-like 0.365 -> 0.281 (-23%), csf-like 0.16 -> 0.123 (-23%).

## sim_run
Simulation [[sim:r1/tubes]]: r1 (gre2d) on phantom tubes with fake 1, cpu, from cache.
Acquisition: 64 x 64 samples, FOV 200 x 200 mm; 64 repetitions simulated on a 64^2 grid, starting from full magnetisation (only the sequence's own dummy scans approach steady state).
Sequence at r1: TE 4.2 ms, TR 10 ms, flip_angle 15 deg, Ny 64, Nx 64.
Signal: peak 471; k-space centre line is ADC 32 (acquisition order), its peak 471.
Image magnitude: max 1.36, mean 0.1, no noise added.
Mean signal per tissue (brightest first, relative to the brightest): fat-like 0.971 (1), wm-like 0.633 (0.65), short-T2 0.536 (0.55), long-T2 0.464 (0.48), gm-like 0.365 (0.38), csf-like 0.16 (0.16).
Largest contrast: fat-like/csf-like = 6.07.
Compared with r2 on the same phantom: fat-like 0.747 -> 0.971 (+30%), wm-like 0.487 -> 0.633 (+30%), short-T2 0.412 -> 0.536 (+30%), long-T2 0.357 -> 0.464 (+30%), gm-like 0.281 -> 0.365 (+30%), csf-like 0.123 -> 0.16 (+30%).

## sim_run (error)
Error: the fake engine has no phantom "nope"; phantoms: tubes, brainweb-axial, broken.

## sim_summary
Simulation [[sim:r2/tubes]]: r2 (gre2d) on phantom tubes with fake 1, cpu, 64 ms.
Acquisition: 64 x 64 samples, FOV 200 x 200 mm; 64 repetitions simulated on a 64^2 grid, starting from full magnetisation (only the sequence's own dummy scans approach steady state).
Sequence at r2: TE 4.2 ms, TR 10 ms, flip_angle 30 deg, Ny 64, Nx 64.
Signal: peak 362; k-space centre line is ADC 32 (acquisition order), its peak 362.
Image magnitude: max 1.05, mean 0.1, no noise added.
Mean signal per tissue (brightest first, relative to the brightest): fat-like 0.747 (1), wm-like 0.487 (0.65), short-T2 0.412 (0.55), long-T2 0.357 (0.48), gm-like 0.281 (0.38), csf-like 0.123 (0.16).
Largest contrast: fat-like/csf-like = 6.07.
Compared with r1 on the same phantom: fat-like 0.971 -> 0.747 (-23%), wm-like 0.633 -> 0.487 (-23%), short-T2 0.536 -> 0.412 (-23%), long-T2 0.464 -> 0.357 (-23%), gm-like 0.365 -> 0.281 (-23%), csf-like 0.16 -> 0.123 (-23%).