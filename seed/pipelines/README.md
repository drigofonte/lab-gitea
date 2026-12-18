# pipelines

Pipelines shared by every App Factory app. App repos call them with `uses:`; they hold
no pipeline logic of their own.

- `.gitea/workflows/build-app.yaml`: build the image, push it, deploy it to UAT.
