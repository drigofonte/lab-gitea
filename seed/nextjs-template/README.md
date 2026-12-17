# ${REPO_DESCRIPTION}

App `${REPO_NAME}`, created by the App Factory from the Next.js template.

- Push to `main`: the pipeline builds an image and deploys it to UAT (`${REPO_NAME}-uat`).
- Promote to prod (`${REPO_NAME}-prd`) through the App Factory API.
- Do not edit `k8s/values/dev/*.yaml` by hand; the pipeline and the App Factory own them.
