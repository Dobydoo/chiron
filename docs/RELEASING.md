# Releasing Chiron

Versions carry no `v` prefix, for example `0.1.0`.

## Instances

- `work.1505s.com` is private and personal. It is not part of the public
  release and may carry extra features.
- `chiron-dev.1505s.com` is the dev instance, used to test a dev release
  before it goes public. Its data may be wiped for fresh-install tests,
  for example when the setup wizard changes. It sits behind Cloudflare
  Access, so the public only sees a plain 404.
- `chiron.1505s.com` is production, installed from the public release and
  tested again after each release. Its data must not be wiped.

## Dev release

1. Bump the version in the usual places to the next release version, for
   example `0.1.1`.
2. Tag a dev build and push the tag:

   ```sh
   git tag 0.1.1-dev.1
   git push origin 0.1.1-dev.1
   ```

   The workflows build the server package, the Docker image and the five
   desktop installers, and publish them as a GitHub pre-release marked
   `(dev)`. Docker gets the tags `0.1.1-dev.1` and `dev`; `latest` is not
   touched.
3. Install the dev package on `chiron-dev.1505s.com` and test there.
   Repeat with `0.1.1-dev.2`, and so on, until it is ready.

## Public release

1. Tag the release version and push the tag:

   ```sh
   git tag 0.1.1
   git push origin 0.1.1
   ```

   The same workflows publish the public GitHub Release and move the
   Docker `latest` tag.
2. Update `chiron.1505s.com` from the public package and test the
   released build there. Keep its data.
