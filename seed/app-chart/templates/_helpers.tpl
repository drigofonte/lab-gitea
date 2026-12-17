{{- define "app.labels" -}}
app.kubernetes.io/name: {{ .Values.app.id }}
app.kubernetes.io/managed-by: app-factory
app-factory/app-id: {{ .Values.app.id }}
app-factory/env: {{ .Values.app.env }}
{{- end }}

{{- define "app.selector" -}}
app.kubernetes.io/name: {{ .Values.app.id }}
{{- end }}

{{- define "app.image" -}}
{{- if .Values.image.digest -}}
{{ .Values.image.repository }}@{{ .Values.image.digest }}
{{- else -}}
{{ .Values.image.repository }}:{{ .Values.image.newTag }}
{{- end -}}
{{- end }}
