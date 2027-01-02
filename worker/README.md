# Gallery service (Cloudflare Worker)

`worker.js` takes a board submitted from Shapy (**File → Submit to gallery…**) and opens a pull request adding it as `gallery/boards/<id>/` in this repository. Nothing appears in the gallery until that pull request is merged. It runs on Cloudflare's free Workers plan.

The service can only **add** a new board folder through a pull request. It can't change or delete boards already in the gallery, and the Gallery workflow fails any submission that touches files outside its own folder.

## Set up (once)

1. **Turnstile** (the "are you human" check): Cloudflare dashboard → **Turnstile → Add widget** (or Spin). Hostname `brocchini.github.io`, mode Managed. Keep the **site key** and the **secret key**.
2. **GitHub token:** [new fine-grained token](https://github.com/settings/personal-access-tokens/new), repository access **only brocchini/shapy-community**, permissions **Contents: read and write** and **Pull requests: read and write**.
3. **Worker:** dashboard → **Workers & Pages → Create → Start with Hello World**, name `shapy-gallery`, **Deploy**. Then **Edit code**, replace everything with `worker.js` from this folder, and **Deploy**.
4. **Settings → Variables and Secrets → Add**:
   - `GITHUB_TOKEN` (Secret): the token from step 2
   - `TURNSTILE_SECRET` (Secret): the secret key from step 1
   - `GITHUB_REPO` (Text): `brocchini/shapy-community`
5. Open the Worker's address (`https://shapy-gallery.<account>.workers.dev`). It should show `{"ok":true,"service":"shapy-gallery","repo":"brocchini/shapy-community"}`. If it lists `missing` settings, add those.
6. Shapy needs the Worker's address and the Turnstile **site key** in `js/gallerySubmit.js` (`GALLERY_SUBMIT`). Both are public; the secrets stay in Cloudflare.

Optional settings: `BOARDS_DIR` (default `gallery/boards`), `BASE_BRANCH` (default `main`), `ALLOWED_ORIGINS` (default `https://brocchini.github.io`).

## Limits

Each photo or video can be up to 25 MB (Shapy shrinks photos before sending), with up to 12 photos and 4 videos per board. Every submission needs a Turnstile pass. To update the service, paste the new `worker.js` into **Edit code** and deploy again.
