# Shared Jarvis orb

`JarvisOrb.tsx` is the Windows canvas host for the existing Jarvis lattice.
The four files in `shared/` are byte-identical copies from `apps/web/src/`:
appearance, motion, lattice geometry and canvas painter. They are copied locally
to keep this package independently buildable without changing root workspaces.

Use `npm run check:orb` to compare the copies against this checkout's web source.
After an intentional shared visual change, use `npm run sync:orb` and review the
diff. Do not restyle the orb in the Windows screen.

`shared/voice-presentation.ts` contains only the state type needed by the copied
renderer. It is not a voice implementation and imports no service layer. The
preview renders idle state, with a small awake-level change on interaction.
