// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
//
// Entry point for the bundled browser build. Re-exports only the named symbols
// the explorer uses, grouped into a single global namespace by service. Keeps
// the bundle small and gives explorer.js a clear, vendor-managed surface to
// import from.
export * as S3 from '@aws-sdk/client-s3';
export * as IAM from '@aws-sdk/client-iam';
export * as STS from '@aws-sdk/client-sts';
export * as LibStorage from '@aws-sdk/lib-storage';
export * as S3Presigner from '@aws-sdk/s3-request-presigner';
// Cognito Identity: used only by the optional "role-selection" OIDC flow
// (Cognito Identity Pool enhanced flow + CustomRoleArn). Unauthenticated
// GetId / GetCredentialsForIdentity calls; no static credentials required.
export * as CognitoIdentity from '@aws-sdk/client-cognito-identity';
