variable "project_id" {
  type = string
}

variable "region" {
  type = string
}

variable "repository_id" {
  type    = string
  default = "fact-checker-ke"
}

variable "cleanup_policy_dry_run" {
  description = "true: the policies only log what they would delete. Set false only after reading that log and running scripts/gcp/pin-live-images.sh."
  type        = bool
  default     = true
}

variable "keep_count" {
  description = "Newest versions of each image kept whatever their age or tags."
  type        = number
  default     = 5
}

variable "protected_digests" {
  description = "sha256:... digests Terraform pins; never deleted."
  type        = list(string)
  default     = []
}

resource "google_artifact_registry_repository" "this" {
  project       = var.project_id
  location      = var.region
  repository_id = var.repository_id
  format        = "DOCKER"
  description   = "fact_checker_ke container images, referenced by digest (ADR-0016)."

  # No cost guardrail concept applies here (storage-only, billed per GB,
  # no always-on compute) — nothing for plan-guard to police.
  cleanup_policy_dry_run = var.cleanup_policy_dry_run

  # Delete everything, tagged or not, except what a KEEP policy matches (KEEP
  # wins). Registry cannot see what Cloud Run runs: pin-live-images.sh tags
  # those images keep-<name>.
  cleanup_policies {
    id     = "delete-all-but-kept"
    action = "DELETE"
    condition {
      tag_state  = "ANY"
      older_than = "86400s" # 1 day: never race a push that is being deployed
    }
  }
  cleanup_policies {
    id     = "keep-recent"
    action = "KEEP"
    most_recent_versions {
      keep_count = var.keep_count
    }
  }
  cleanup_policies {
    id     = "keep-live"
    action = "KEEP"
    condition {
      tag_state    = "TAGGED"
      tag_prefixes = ["keep-"]
    }
  }
  dynamic "cleanup_policies" {
    for_each = length(var.protected_digests) > 0 ? [var.protected_digests] : []
    content {
      id     = "keep-terraform-pins"
      action = "KEEP"
      condition {
        tag_state             = "ANY"
        version_name_prefixes = cleanup_policies.value
      }
    }
  }
}

output "repository_id" {
  value = google_artifact_registry_repository.this.repository_id
}

output "name" {
  value = google_artifact_registry_repository.this.name
}

output "docker_path" {
  value = "${var.region}-docker.pkg.dev/${var.project_id}/${google_artifact_registry_repository.this.repository_id}"
}
