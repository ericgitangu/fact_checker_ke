module "artifact_registry" {
  source        = "../../modules/artifact_registry_repository"
  project_id    = var.project_id
  region        = var.artifact_registry_region
  repository_id = "fact-checker-ke"
  protected_digests = distinct(compact([
    for image in [var.api_image, var.pipeline_image, var.migrate_image] :
    try(regex("sha256:[0-9a-f]{64}", image), "")
  ]))
}
