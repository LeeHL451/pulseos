## sim_run (error)
Error: no sequence has been built in this session yet.

## seq_build
Built r1 (init, model): initial 2D GRE build; timing OK. Sequence gre2d (main), duration 640 ms, 320 blocks.
Timing check: OK (pypulseq check_timing found no errors).

## sim_summary (error)
Error: No simulation has run in this session yet. Call sim_run.

## sim_run
Simulation [[sim:r1/tubes]]: r1 (gre2d) on phantom tubes with fake 1, cpu, 64 ms.
Parameters: set tubes-3t; fat-like tubes-3t-fat-like (T1 0.37 s, T2 0.125 s, PD 1); wm-like tubes-3t-wm-like (T1 0.83 s, T2 0.075 s, PD 0.7); gm-like tubes-3t-gm-like (T1 1.56 s, T2 0.083 s, PD 0.8); long-T2 tubes-3t-long-T2 (T1 1.2 s, T2 0.3 s, PD 0.9); short-T2 tubes-3t-short-T2 (T1 1 s, T2 0.03 s, PD 0.9); csf-like tubes-3t-csf-like (T1 4.16 s, T2 1.65 s, PD 1). From pulseos, TUBES in sims/mrzero-mcp/src/mrzero_mcp/phantoms.py; its values equal….
Acquisition: 64 x 64 samples, FOV 200 x 200 mm; 64 repetitions simulated on a 64^2 grid, starting from full magnetisation (only the sequence's own dummy scans approach steady state).
Sequence at r1: TE 4.2 ms, TR 10 ms, flip_angle 15 deg, Ny 64, Nx 64.
Signal: peak 471; k-space centre line is ADC 32 (acquisition order), its peak 471.
Image magnitude: max 1.36, mean 0.1, no noise added.
Mean signal per tissue (brightest first, relative to the brightest): fat-like 0.971 (1), wm-like 0.633 (0.65), short-T2 0.536 (0.55), long-T2 0.464 (0.48), gm-like 0.365 (0.38), csf-like 0.16 (0.16).
Largest contrast: fat-like/csf-like = 6.07.

## seq_set_params
Built r2 (param, model): flip 15 -> 30 deg; timing OK. Sequence gre2d (main), duration 640 ms, 320 blocks.
Parameter changes: gre2d:param.flip_angle 15 -> 30 deg.
Roles: gre2d:excitation changed.
Timing check: OK (pypulseq check_timing found no errors).

## sim_run
Simulation [[sim:r2/tubes]]: r2 (gre2d) on phantom tubes with fake 1, cpu, 64 ms.
Parameters: set tubes-3t; fat-like tubes-3t-fat-like (T1 0.37 s, T2 0.125 s, PD 1); wm-like tubes-3t-wm-like (T1 0.83 s, T2 0.075 s, PD 0.7); gm-like tubes-3t-gm-like (T1 1.56 s, T2 0.083 s, PD 0.8); long-T2 tubes-3t-long-T2 (T1 1.2 s, T2 0.3 s, PD 0.9); short-T2 tubes-3t-short-T2 (T1 1 s, T2 0.03 s, PD 0.9); csf-like tubes-3t-csf-like (T1 4.16 s, T2 1.65 s, PD 1). From pulseos, TUBES in sims/mrzero-mcp/src/mrzero_mcp/phantoms.py; its values equal….
Acquisition: 64 x 64 samples, FOV 200 x 200 mm; 64 repetitions simulated on a 64^2 grid, starting from full magnetisation (only the sequence's own dummy scans approach steady state).
Sequence at r2: TE 4.2 ms, TR 10 ms, flip_angle 30 deg, Ny 64, Nx 64.
Signal: peak 362; k-space centre line is ADC 32 (acquisition order), its peak 362.
Image magnitude: max 1.05, mean 0.1, no noise added.
Mean signal per tissue (brightest first, relative to the brightest): fat-like 0.747 (1), wm-like 0.487 (0.65), short-T2 0.412 (0.55), long-T2 0.357 (0.48), gm-like 0.281 (0.38), csf-like 0.123 (0.16).
Largest contrast: fat-like/csf-like = 6.07.
Compared with r1 on the same phantom: fat-like 0.971 -> 0.747 (-23%), wm-like 0.633 -> 0.487 (-23%), short-T2 0.536 -> 0.412 (-23%), long-T2 0.464 -> 0.357 (-23%), gm-like 0.365 -> 0.281 (-23%), csf-like 0.16 -> 0.123 (-23%).

## sim_run
Simulation [[sim:r1/tubes]]: r1 (gre2d) on phantom tubes with fake 1, cpu, from cache.
Parameters: set tubes-3t; fat-like tubes-3t-fat-like (T1 0.37 s, T2 0.125 s, PD 1); wm-like tubes-3t-wm-like (T1 0.83 s, T2 0.075 s, PD 0.7); gm-like tubes-3t-gm-like (T1 1.56 s, T2 0.083 s, PD 0.8); long-T2 tubes-3t-long-T2 (T1 1.2 s, T2 0.3 s, PD 0.9); short-T2 tubes-3t-short-T2 (T1 1 s, T2 0.03 s, PD 0.9); csf-like tubes-3t-csf-like (T1 4.16 s, T2 1.65 s, PD 1). From pulseos, TUBES in sims/mrzero-mcp/src/mrzero_mcp/phantoms.py; its values equal….
Acquisition: 64 x 64 samples, FOV 200 x 200 mm; 64 repetitions simulated on a 64^2 grid, starting from full magnetisation (only the sequence's own dummy scans approach steady state).
Sequence at r1: TE 4.2 ms, TR 10 ms, flip_angle 15 deg, Ny 64, Nx 64.
Signal: peak 471; k-space centre line is ADC 32 (acquisition order), its peak 471.
Image magnitude: max 1.36, mean 0.1, no noise added.
Mean signal per tissue (brightest first, relative to the brightest): fat-like 0.971 (1), wm-like 0.633 (0.65), short-T2 0.536 (0.55), long-T2 0.464 (0.48), gm-like 0.365 (0.38), csf-like 0.16 (0.16).
Largest contrast: fat-like/csf-like = 6.07.
Compared with r2 on the same phantom: fat-like 0.747 -> 0.971 (+30%), wm-like 0.487 -> 0.633 (+30%), short-T2 0.412 -> 0.536 (+30%), long-T2 0.357 -> 0.464 (+30%), gm-like 0.281 -> 0.365 (+30%), csf-like 0.123 -> 0.16 (+30%).

## sim_run (error)
Error: the fake engine has no phantom "nope"; phantoms: tubes, brainweb-axial, broken, voxel, brain-cest.

## sim_summary
Simulation [[sim:r2/tubes]]: r2 (gre2d) on phantom tubes with fake 1, cpu, 64 ms.
Parameters: set tubes-3t; fat-like tubes-3t-fat-like (T1 0.37 s, T2 0.125 s, PD 1); wm-like tubes-3t-wm-like (T1 0.83 s, T2 0.075 s, PD 0.7); gm-like tubes-3t-gm-like (T1 1.56 s, T2 0.083 s, PD 0.8); long-T2 tubes-3t-long-T2 (T1 1.2 s, T2 0.3 s, PD 0.9); short-T2 tubes-3t-short-T2 (T1 1 s, T2 0.03 s, PD 0.9); csf-like tubes-3t-csf-like (T1 4.16 s, T2 1.65 s, PD 1). From pulseos, TUBES in sims/mrzero-mcp/src/mrzero_mcp/phantoms.py; its values equal….
Acquisition: 64 x 64 samples, FOV 200 x 200 mm; 64 repetitions simulated on a 64^2 grid, starting from full magnetisation (only the sequence's own dummy scans approach steady state).
Sequence at r2: TE 4.2 ms, TR 10 ms, flip_angle 30 deg, Ny 64, Nx 64.
Signal: peak 362; k-space centre line is ADC 32 (acquisition order), its peak 362.
Image magnitude: max 1.05, mean 0.1, no noise added.
Mean signal per tissue (brightest first, relative to the brightest): fat-like 0.747 (1), wm-like 0.487 (0.65), short-T2 0.412 (0.55), long-T2 0.357 (0.48), gm-like 0.281 (0.38), csf-like 0.123 (0.16).
Largest contrast: fat-like/csf-like = 6.07.
Compared with r1 on the same phantom: fat-like 0.971 -> 0.747 (-23%), wm-like 0.633 -> 0.487 (-23%), short-T2 0.536 -> 0.412 (-23%), long-T2 0.464 -> 0.357 (-23%), gm-like 0.365 -> 0.281 (-23%), csf-like 0.16 -> 0.123 (-23%).

## sim_run
Simulation [[sim:r2/brainweb-axial]]: r2 (gre2d) on phantom brainweb-axial with fake 1, cpu, 64 ms.
Parameters: set brainweb-3t-gm; gm/wm/csf/vessels/fat brainweb-3t-gm (T1 1.56 s, T2 0.083 s, PD 0.8). From pulseos, MRzero-Core 1.6.0, MRzeroCore/phantom/brainweb/brainweb_data.json: pr….
Acquisition: 64 x 64 samples, FOV 200 x 200 mm; 64 repetitions simulated on a 64^2 grid, starting from full magnetisation (only the sequence's own dummy scans approach steady state).
Sequence at r2: TE 4.2 ms, TR 10 ms, flip_angle 30 deg, Ny 64, Nx 64.
Signal: peak 380; k-space centre line is ADC 32 (acquisition order), its peak 380.
Image magnitude: max 1.15, mean 0.1, no noise added.
Mean signal per tissue (brightest first, relative to the brightest): gm 0.821 (1), wm 0.535 (0.65), fat 0.453 (0.55), vessels 0.392 (0.48), csf 0.309 (0.38).
Largest contrast: gm/csf = 2.66.

## sim_run (error)
Error: Simulation failed (input): Parameter entry "Wang_3T--GM_3T_001_bmsim" (set "Wang_3T--GM_3T_001_bmsim", tissue "fat-like") has not been downloaded yet. Run `pnpm run sim-library:sync` to fetch it. The automatic download failed; check the network connection.

## sim_summary
Simulation [[sim:r1/tubes]]: r1 (gre2d) on phantom tubes with fake 1, cpu, from cache.
Parameters: set tubes-3t; fat-like tubes-3t-fat-like (T1 0.37 s, T2 0.125 s, PD 1); wm-like tubes-3t-wm-like (T1 0.83 s, T2 0.075 s, PD 0.7); gm-like tubes-3t-gm-like (T1 1.56 s, T2 0.083 s, PD 0.8); long-T2 tubes-3t-long-T2 (T1 1.2 s, T2 0.3 s, PD 0.9); short-T2 tubes-3t-short-T2 (T1 1 s, T2 0.03 s, PD 0.9); csf-like tubes-3t-csf-like (T1 4.16 s, T2 1.65 s, PD 1). From pulseos, TUBES in sims/mrzero-mcp/src/mrzero_mcp/phantoms.py; its values equal….
Acquisition: 64 x 64 samples, FOV 200 x 200 mm; 64 repetitions simulated on a 64^2 grid, starting from full magnetisation (only the sequence's own dummy scans approach steady state).
Sequence at r1: TE 4.2 ms, TR 10 ms, flip_angle 15 deg, Ny 64, Nx 64.
Signal: peak 471; k-space centre line is ADC 32 (acquisition order), its peak 471.
Image magnitude: max 1.36, mean 0.1, no noise added.
Mean signal per tissue (brightest first, relative to the brightest): fat-like 0.971 (1), wm-like 0.633 (0.65), short-T2 0.536 (0.55), long-T2 0.464 (0.48), gm-like 0.365 (0.38), csf-like 0.16 (0.16).
Largest contrast: fat-like/csf-like = 6.07.
Compared with r2 on the same phantom: fat-like 0.747 -> 0.971 (+30%), wm-like 0.487 -> 0.633 (+30%), short-T2 0.412 -> 0.536 (+30%), long-T2 0.357 -> 0.464 (+30%), gm-like 0.281 -> 0.365 (+30%), csf-like 0.123 -> 0.16 (+30%).
The latest simulation attempt (r2, tubes) failed: Parameter entry "Wang_3T--GM_3T_001_bmsim" (set "Wang_3T--GM_3T_001_bmsim", tissue "fat-like") has not been downloaded yet. Run `pnpm run sim-library:sync` to fetch it. The automatic download failed; check the network connection.

## sim_run (error)
Error: Simulation failed (input): Parameter entry "WM_3T_default_7pool_bmsim" (set "WM_3T_default_7pool_bmsim", tissue "*") has not been downloaded yet. Run `pnpm run sim-library:sync` to fetch it. The automatic download failed; check the network connection.

## sim_run
Simulation [[sim:r2/voxel]]: r2 (gre2d) on phantom voxel with fake 1, cpu, 17 ms.
Parameters: inline YAML "water-only" for every tissue.
Z-spectrum (one voxel): 17 offsets from -4 to 4 ppm at 3 T, no M0 scan (Z relative to the equilibrium water magnetisation); pools: water, amide.
Minimum: Z = 0.0485 at 0 ppm.
APT point (3.5 ppm): Z = 0.827, MTRasym = 7.28%.
NOE point (-3.5 ppm): Z = 0.9.
Largest |MTRasym|: 7.28% at 3.5 ppm. MTRasym(ppm) = Z(-ppm) - Z(+ppm).

## sim_summary
Simulation [[sim:r2/voxel]]: r2 (gre2d) on phantom voxel with fake 1, cpu, 17 ms.
Parameters: inline YAML "water-only" for every tissue.
Z-spectrum (one voxel): 17 offsets from -4 to 4 ppm at 3 T, no M0 scan (Z relative to the equilibrium water magnetisation); pools: water, amide.
Minimum: Z = 0.0485 at 0 ppm.
APT point (3.5 ppm): Z = 0.827, MTRasym = 7.28%.
NOE point (-3.5 ppm): Z = 0.9.
Largest |MTRasym|: 7.28% at 3.5 ppm. MTRasym(ppm) = Z(-ppm) - Z(+ppm).

## sim_run
Simulation [[sim:r2/brain-cest]]: r2 (gre2d) on phantom brain-cest with fake 1, cpu, 17 ms.
Parameters: set brainweb-3t; csf brainweb-3t-csf; gm brainweb-3t-gm; wm brainweb-3t-wm. From pulseos, MRzero-Core 1.6.0, MRzeroCore/phantom/brainweb/brainweb_data.json: pr….
Slice: coronal · -25 mm · FOV 100 × 80 mm, 16.7 mm thick (position from the phantom centre along the slice normal).
Z-spectrum (mean over gm and wm; the panel shows each voxel's own spectrum on hover): 17 offsets from -4 to 4 ppm at 3 T, no M0 scan (Z relative to the equilibrium water magnetisation); pools: water, amide.
Minimum: Z = 0.0488 at 0 ppm.
APT point (3.5 ppm): Z = 0.841, MTRasym = 5.88%.
NOE point (-3.5 ppm): Z = 0.9.
Largest |MTRasym|: 5.88% at 3.5 ppm. MTRasym(ppm) = Z(-ppm) - Z(+ppm).

## sim_run (error)
Error: invalid arguments: "orientation" must be one of ["axial","coronal","sagittal"]

## sim_run (error)
Error: Simulation failed (input): the fake engine rejected r2 (gre2d): slice 95 mm is outside the phantom (+/- 40 mm along the axial normal)