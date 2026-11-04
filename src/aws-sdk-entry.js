// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
//
// Entry for the SDK bundle: only the namespaces the app uses, so esbuild can
// tree-shake the rest.
export * as S3 from '@aws-sdk/client-s3';
export * as IAM from '@aws-sdk/client-iam';
export * as STS from '@aws-sdk/client-sts';
export * as LibStorage from '@aws-sdk/lib-storage';
export * as S3Presigner from '@aws-sdk/s3-request-presigner';
// Only for the optional "role-selection" OIDC flow (Identity Pool enhanced flow).
export * as CognitoIdentity from '@aws-sdk/client-cognito-identity';
