{{- define "starmate-preprod.previewName" -}}
{{ printf "%s-rd-p1-preview" (.Release.Name | trunc 49 | trimSuffix "-") }}
{{- end -}}

{{- define "starmate-preprod.redisName" -}}
{{ printf "%s-redis" (.Release.Name | trunc 48 | trimSuffix "-") }}
{{- end -}}

{{- define "starmate-preprod.image" -}}
{{- $repository := required "image.repository is required for an enabled component" .repository -}}
{{- $digest := required "image.digest is required for an enabled component" .digest -}}
{{- if not (regexMatch "^sha256:[a-f0-9]{64}$" $digest) -}}
{{- fail "image.digest must be a sha256 digest" -}}
{{- end -}}
{{ printf "%s@%s" $repository $digest | quote }}
{{- end -}}
