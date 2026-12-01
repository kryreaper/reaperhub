<#
.SYNOPSIS
  Upload ReaperHub to S3 and invalidate a CloudFront distribution.

.DESCRIPTION
  Requires the AWS CLI v2 on PATH and credentials with s3:PutObject and
  cloudfront:CreateInvalidation. Nothing in this repo can create the bucket or
  distribution for you — see deploy/README.md.

.EXAMPLE
  ./deploy/upload-aws.ps1 -Bucket reaperhub-site -DistributionId E1234567890ABC

.EXAMPLE
  ./deploy/upload-aws.ps1 -Bucket reaperhub-site -GameDir ..\pokesurvivor-build -DryRun
#>
param(
  [Parameter(Mandatory = $true)][string]$Bucket,
  [string]$DistributionId = '',
  [string]$Profile = 'default',
  [string]$Region = 'us-east-1',
  [string]$GameDir = '',
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot

if (-not (Get-Command aws -ErrorAction SilentlyContinue)) {
  throw 'AWS CLI not found. Install aws-cli v2 and configure credentials first.'
}

$dry = @()
if ($DryRun) { $dry = @('--dryrun') }

Write-Host "Mirror check..." -ForegroundColor Cyan
& node (Join-Path $root 'scripts/check-mirror-paths.mjs')
if ($LASTEXITCODE -ne 0) { throw 'Mirror check failed; refusing to upload.' }

$excludes = @(
  '--exclude', '.git/*',
  '--exclude', '.venv/*',
  '--exclude', 'docs/*',
  '--exclude', 'scripts/*',
  '--exclude', 'deploy/*',
  '--exclude', '*.pyc',
  '--exclude', '__pycache__/*'
)

Write-Host "Uploading site to s3://$Bucket ..." -ForegroundColor Cyan
& aws s3 sync $root "s3://$Bucket" --profile $Profile --region $Region @excludes @dry
if ($LASTEXITCODE -ne 0) { throw 's3 sync failed.' }

if ($GameDir) {
  $resolved = Resolve-Path $GameDir
  Write-Host "Uploading game to s3://$Bucket/pokesurvivor ..." -ForegroundColor Cyan
  & aws s3 sync $resolved "s3://$Bucket/pokesurvivor" --profile $Profile --region $Region @dry
  if ($LASTEXITCODE -ne 0) { throw 'game sync failed.' }
}

if (-not $DryRun) {
  Write-Host 'Setting cache headers on HTML ...' -ForegroundColor Cyan
  & aws s3 cp (Join-Path $root 'index.html') "s3://$Bucket/index.html" `
    --profile $Profile --region $Region `
    --cache-control 'no-cache' --content-type 'text/html; charset=utf-8'
}

if ($DistributionId -and -not $DryRun) {
  Write-Host "Invalidating $DistributionId ..." -ForegroundColor Cyan
  & aws cloudfront create-invalidation --distribution-id $DistributionId --paths '/*' --profile $Profile
}

Write-Host 'Done.' -ForegroundColor Green
