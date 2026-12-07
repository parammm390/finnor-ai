import { readFileSync } from "node:fs"
import { loadContract } from "./release-policy.mjs"
import { expectedProductionOidcSubject } from "./production-mutation-guard.mjs"

// Render locally so CloudFormation installs the same document the release verifies.
const document = JSON.parse(
  readFileSync(new URL("../../infra/aws/finnor-ec2-stage.json", import.meta.url), "utf8"),
)
const activationDocument = JSON.parse(
  readFileSync(new URL("../../infra/aws/finnor-ec2-activate.json", import.meta.url), "utf8"),
)
const ref = (name) => ({ Ref: name })
const sub = (expression) => ({ "Fn::Sub": expression })
const context = (why, must) => ({ "com.aws.cloudformation.Context": { why, must } })
const bucketArn = { "Fn::GetAtt": ["Artifacts", "Arn"] }
const candidateArn = sub("${Artifacts.Arn}/production-candidates/*/*.tar")
const instanceArn = sub(
  "arn:${AWS::Partition}:ec2:${AWS::Region}:${AWS::AccountId}:instance/${OriginInstance}",
)
const documentArn = sub(
  "arn:${AWS::Partition}:ssm:${AWS::Region}:${AWS::AccountId}:document/${StageDocument}",
)
const activationDocumentArn = sub(
  "arn:${AWS::Partition}:ssm:${AWS::Region}:${AWS::AccountId}:document/${ActivationDocument}",
)
const requestedRegion = { StringEquals: { "aws:RequestedRegion": ref("AWS::Region") } }

const stack = {
  AWSTemplateFormatVersion: "2010-09-09",
  Description: "Let the protected FINNOR release stage and activate certified artifacts on the existing origin.",
  Metadata: { AWSToolsMetrics: { AWSAgentToolkit: "aws-cloudformation@2" } },
  Parameters: {
    ExpectedProject: {
      Type: "String",
      AllowedPattern: "[0-9]{12}",
      Description: "AWS project verified to own the live origin.",
    },
    OriginInstance: {
      Type: "AWS::EC2::Instance::Id",
      Description: "Running ARM64 instance reported by the public FINNOR release.",
    },
    OriginRolePathAndName: {
      Type: "String",
      AllowedPattern: "([^/]+/)*[a-zA-Z0-9+=,.@_-]{1,64}",
      MaxLength: 576,
      Description: "Existing instance profile role path and name, without a leading slash.",
    },
    GitHubProvider: {
      Type: "String",
      AllowedValues: ["existing", "create"],
      Description: "Use the existing GitHub OIDC issuer, or create it when absent.",
    },
  },
  Rules: {
    ProductionOrigin: {
      Assertions: [
        {
          Assert: { "Fn::Equals": [ref("AWS::AccountId"), ref("ExpectedProject")] },
          AssertDescription: "Select the AWS project that owns the origin.",
        },
        {
          Assert: { "Fn::Equals": [ref("AWS::Region"), "us-east-1"] },
          AssertDescription: "The production staging transport targets us-east-1.",
        },
      ],
    },
  },
  Conditions: { CreateGitHubIssuer: { "Fn::Equals": [ref("GitHubProvider"), "create"] } },
  Resources: {
    GitHubIssuer: {
      Type: "AWS::IAM::OIDCProvider",
      Condition: "CreateGitHubIssuer",
      DeletionPolicy: "Retain",
      UpdateReplacePolicy: "Retain",
      Metadata: context("Federate the protected release with short-lived credentials.", [
        "Preserve a shared issuer when retiring this stack.",
      ]),
      Properties: { Url: "https://token.actions.githubusercontent.com", ClientIdList: ["sts.amazonaws.com"] },
    },
    Artifacts: {
      Type: "AWS::S3::Bucket",
      DeletionPolicy: "Retain",
      UpdateReplacePolicy: "Retain",
      Metadata: context("Keep a short window of retryable, content-addressed release candidates.", [
        "Keep candidates private and expire their stored versions.",
      ]),
      Properties: {
        PublicAccessBlockConfiguration: {
          BlockPublicAcls: true,
          IgnorePublicAcls: true,
          BlockPublicPolicy: true,
          RestrictPublicBuckets: true,
        },
        OwnershipControls: { Rules: [{ ObjectOwnership: "BucketOwnerEnforced" }] },
        BucketEncryption: {
          ServerSideEncryptionConfiguration: [{ ServerSideEncryptionByDefault: { SSEAlgorithm: "AES256" } }],
        },
        VersioningConfiguration: { Status: "Enabled" },
        LifecycleConfiguration: {
          Rules: [
            {
              Id: "ExpireCandidates",
              Status: "Enabled",
              Prefix: "production-candidates/",
              ExpirationInDays: 1,
              NoncurrentVersionExpiration: { NoncurrentDays: 1 },
            },
            {
              Id: "RemoveExpiredMarkers",
              Status: "Enabled",
              Prefix: "production-candidates/",
              ExpiredObjectDeleteMarker: true,
            },
          ],
        },
      },
    },
    HostReadAccess: {
      Type: "AWS::S3::BucketPolicy",
      Metadata: context("Grant read access to the existing host without changing its role.", [
        "Accept credentials issued to the verified instance for candidate reads.",
      ]),
      Properties: {
        Bucket: ref("Artifacts"),
        PolicyDocument: {
          Version: "2012-10-17",
          Statement: [
            {
              Sid: "RequireTLS",
              Effect: "Deny",
              Principal: "*",
              Action: "s3:*",
              Resource: [bucketArn, sub("${Artifacts.Arn}/*")],
              Condition: { Bool: { "aws:SecureTransport": "false" } },
            },
            {
              Sid: "OriginReadsCandidates",
              Effect: "Allow",
              Action: "s3:GetObject",
              Resource: candidateArn,
              Principal: {
                AWS: sub("arn:${AWS::Partition}:iam::${AWS::AccountId}:role/${OriginRolePathAndName}"),
              },
              Condition: { ArnEquals: { "ec2:SourceInstanceArn": instanceArn } },
            },
          ],
        },
      },
    },
    StageDocument: {
      Type: "AWS::SSM::Document",
      Metadata: context("Install the source-controlled archive validation command.", [
        "Release CI must match the installed version, document content and digest.",
      ]),
      Properties: {
        Name: "Finnor-Stage-Certified-Web",
        DocumentType: "Command",
        DocumentFormat: "JSON",
        TargetType: "/AWS::EC2::Instance",
        UpdateMethod: "NewVersion",
        Content: document,
      },
    },
    StageRole: {
      Type: "AWS::IAM::Role",
      Metadata: context("Allow a protected release to stage a build on the verified origin.", [
        "Restrict command execution to the staging document and that one instance.",
      ]),
      Properties: {
        AssumeRolePolicyDocument: {
          Version: "2012-10-17",
          Statement: [
            {
              Effect: "Allow",
              Action: "sts:AssumeRoleWithWebIdentity",
              Principal: {
                Federated: {
                  "Fn::If": [
                    "CreateGitHubIssuer",
                    ref("GitHubIssuer"),
                    sub(
                      "arn:${AWS::Partition}:iam::${AWS::AccountId}:oidc-provider/token.actions.githubusercontent.com",
                    ),
                  ],
                },
              },
              Condition: {
                StringEquals: {
                  "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
                  "token.actions.githubusercontent.com:sub": expectedProductionOidcSubject(loadContract()),
                },
              },
            },
          ],
        },
        Policies: [
          {
            PolicyName: "StageCertifiedWeb",
            PolicyDocument: {
              Version: "2012-10-17",
              Statement: [
                { Sid: "CheckPlan", Effect: "Allow", Action: "freetier:GetAccountPlanState", Resource: "*" },
                {
                  Sid: "CheckInstanceAndCommand",
                  Effect: "Allow",
                  Action: [
                    "ec2:DescribeInstances",
                    "ssm:DescribeInstanceInformation",
                    "ssm:GetCommandInvocation",
                  ],
                  Resource: "*",
                  Condition: requestedRegion,
                },
                {
                  Sid: "ReadStageDocument",
                  Effect: "Allow",
                  Action: ["ssm:DescribeDocument", "ssm:GetDocument"],
                  Resource: documentArn,
                },
                {
                  Sid: "StageOnOrigin",
                  Effect: "Allow",
                  Action: "ssm:SendCommand",
                  Resource: [documentArn, instanceArn],
                },
                {
                  Sid: "CheckBucketRegion",
                  Effect: "Allow",
                  Action: "s3:GetBucketLocation",
                  Resource: bucketArn,
                },
                { Sid: "VerifyCandidate", Effect: "Allow", Action: "s3:GetObject", Resource: candidateArn },
                {
                  Sid: "CreateCandidate",
                  Effect: "Allow",
                  Action: "s3:PutObject",
                  Resource: candidateArn,
                  Condition: {
                    StringEquals: { "s3:x-amz-server-side-encryption": "AES256", "s3:if-none-match": "*" },
                  },
                },
              ],
            },
          },
        ],
      },
    },
  },
  Outputs: {
    StageAccount: { Value: ref("AWS::AccountId") },
    StageInstance: { Value: ref("OriginInstance") },
    StageBucket: { Value: ref("Artifacts") },
    StageRoleArn: { Value: { "Fn::GetAtt": ["StageRole", "Arn"] } },
    StageDocumentName: { Value: ref("StageDocument") },
  },
}

stack.Resources.ActivationDocument = {
  Type: "AWS::SSM::Document",
  Metadata: context("Install the fixed command that activates the certified, prepared runtime.", [
    "Use the staging lock and invoke only the staged release's verified activation source.",
  ]),
  Properties: {
    ...stack.Resources.StageDocument.Properties,
    Name: "Finnor-Activate-Certified-Release",
    Content: activationDocument,
  },
}
const stageRole = stack.Resources.StageRole.Properties
stack.Resources.ActivationRole = {
  Type: "AWS::IAM::Role",
  Metadata: context("Allow the protected release to activate traffic on the verified origin.", [
    "Restrict command execution to the activation document and the verified instance.",
  ]),
  Properties: {
    AssumeRolePolicyDocument: stageRole.AssumeRolePolicyDocument,
    Policies: [{
      PolicyName: "ActivateCertifiedRelease",
      PolicyDocument: {
        Version: "2012-10-17",
        Statement: [
          ...stageRole.Policies[0].PolicyDocument.Statement.filter(
            statement => statement.Sid === "CheckPlan" || statement.Sid === "CheckInstanceAndCommand",
          ),
          {
            Sid: "ReadActivationDocument",
            Effect: "Allow",
            Action: ["ssm:DescribeDocument", "ssm:GetDocument"],
            Resource: activationDocumentArn,
          },
          {
            Sid: "ActivateOnOrigin",
            Effect: "Allow",
            Action: "ssm:SendCommand",
            Resource: [activationDocumentArn, instanceArn],
          },
        ],
      },
    }],
  },
}
stack.Outputs.ActivationRoleArn = { Value: { "Fn::GetAtt": ["ActivationRole", "Arn"] } }
stack.Outputs.ActivationDocumentName = { Value: ref("ActivationDocument") }

stageRole.Policies.push({
  PolicyName: "ReadProductionMigrationConnection",
  PolicyDocument: {
    Version: "2012-10-17",
    Statement: [{
      Effect: "Allow",
      Action: "secretsmanager:GetSecretValue",
      Resource: sub("arn:${AWS::Partition}:secretsmanager:${AWS::Region}:${AWS::AccountId}:secret:finnor/prod/migrations-database-url-??????"),
      Condition: requestedRegion,
    }],
  },
})

stageRole.Policies.push({
  PolicyName: "ProvisionProductionWorkerConnection",
  PolicyDocument: {
    Version: "2012-10-17",
    Statement: [{
      Effect: "Allow",
      Action: ["secretsmanager:GetSecretValue", "secretsmanager:CreateSecret", "secretsmanager:PutSecretValue"],
      Resource: sub("arn:${AWS::Partition}:secretsmanager:${AWS::Region}:${AWS::AccountId}:secret:finnor/prod/worker-database-url-??????"),
      Condition: requestedRegion,
    }],
  },
})

process.stdout.write(JSON.stringify(stack, null, 2) + "\n")
