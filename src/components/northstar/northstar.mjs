// Synthetic deal projected from the disposable PostgreSQL harness.
export const seed={
  "requests": [
    {
      "id": "f129c430-a8d3-42bd-9000-000000000322",
      "dealId": "f129c430-a8d3-42bd-9000-000000000321",
      "workstreamId": "a8c79ce0-4b10-4a6e-a9dd-9aecacec4388",
      "ownerPartyId": "f129c430-a8d3-42bd-9000-000000000002",
      "ownerPartyType": "employee",
      "requestText": "Provide Atlas’s countersigned customer schedule.",
      "requiresAcceptedDeliverable": true,
      "requestedFromDealPartyId": "71a0e10d-d692-42ef-b514-b4e51e54574c",
      "state": "open",
      "version": 1,
      "dueAt": null,
      "overdue": false
    }
  ],
  "deliverables": [
    {
      "id": "8fe4471f-ae03-4fe6-9f6e-9487021af7c8",
      "dealId": "f129c430-a8d3-42bd-9000-000000000321",
      "workstreamId": "a8c79ce0-4b10-4a6e-a9dd-9aecacec4388",
      "requestId": "f129c430-a8d3-42bd-9000-000000000322",
      "description": "Atlas countersigned customer schedule",
      "state": "expected",
      "version": 1,
      "kind": "closing_schedule",
      "dueAt": null
    }
  ],
  "milestones": [
    {
      "id": "f84250ae-d447-4130-9a2a-b5ae6a5a6c16",
      "name": "Atlas parent consent covering subsidiary customers",
      "dealId": "f129c430-a8d3-42bd-9000-000000000321",
      "ownerPartyId": "f129c430-a8d3-42bd-9000-000000000002",
      "ownerPartyType": "employee",
      "targetAt": "2026-12-11T17:00:00.000Z",
      "state": "pending",
      "version": 1,
      "kind": "filing"
    }
  ],
  "dependencies": [
    {
      "id": "f129c430-a8d3-42bd-9000-000000000323",
      "dealId": "f129c430-a8d3-42bd-9000-000000000321",
      "blockerType": "pe_milestone",
      "blockerId": "f84250ae-d447-4130-9a2a-b5ae6a5a6c16",
      "blockedType": "pe_closing_item",
      "blockedId": "f9bea856-90d9-48bb-844f-6d17f530b1cd",
      "relation": "blocks",
      "version": 1
    },
    {
      "id": "f129c430-a8d3-42bd-9000-000000000325",
      "dealId": "f129c430-a8d3-42bd-9000-000000000321",
      "blockerType": "pe_request",
      "blockerId": "f129c430-a8d3-42bd-9000-000000000322",
      "blockedType": "pe_milestone",
      "blockedId": "f84250ae-d447-4130-9a2a-b5ae6a5a6c16",
      "relation": "blocks",
      "version": 1
    }
  ],
  "closingItems": [
    {
      "id": "f9bea856-90d9-48bb-844f-6d17f530b1cd",
      "dealId": "f129c430-a8d3-42bd-9000-000000000321",
      "workstreamId": "a8c79ce0-4b10-4a6e-a9dd-9aecacec4388",
      "ownerPartyId": "f129c430-a8d3-42bd-9000-000000000002",
      "ownerPartyType": "employee",
      "itemText": "File the subsidiary transfer schedule",
      "category": "filing",
      "requiredForClose": true,
      "verificationEvidenceRequired": true,
      "state": "open",
      "version": 1,
      "dueAt": null
    },
    {
      "id": "f129c430-a8d3-42bd-9000-000000000324",
      "dealId": "f129c430-a8d3-42bd-9000-000000000321",
      "workstreamId": "a8c79ce0-4b10-4a6e-a9dd-9aecacec4388",
      "ownerPartyId": "f129c430-a8d3-42bd-9000-000000000002",
      "ownerPartyType": "employee",
      "itemText": "Verify written lender consent",
      "category": "signature",
      "requiredForClose": true,
      "verificationEvidenceRequired": true,
      "state": "open",
      "version": 1,
      "dueAt": null
    }
  ],
  "workstreams": [
    {
      "id": "a8c79ce0-4b10-4a6e-a9dd-9aecacec4388",
      "name": "Deal execution",
      "dealId": "f129c430-a8d3-42bd-9000-000000000321",
      "ownerPartyId": "f129c430-a8d3-42bd-9000-000000000002",
      "ownerPartyType": "employee",
      "state": "not_started",
      "version": 1,
      "kind": "legal"
    }
  ],
  "closingConditions": [],
  "dealRisks": [],
  "findings": [],
  "workLinks": [],
  "dealParties": [
    {
      "id": "71a0e10d-d692-42ef-b514-b4e51e54574c",
      "dealId": "f129c430-a8d3-42bd-9000-000000000321",
      "state": "active",
      "version": 1
    }
  ],
  "deal": {
    "id": "f129c430-a8d3-42bd-9000-000000000321",
    "name": "Project Northstar",
    "graphVersion": 10,
    "signedLoiAt": "2026-12-01T12:00:00.000Z",
    "targetClosingAt": "2026-12-18T17:00:00.000Z",
    "version": 1
  },
  "verifiedClosing": {
    "status": "NOT_REGISTERED",
    "specDigest": null,
    "programme": null,
    "reasons": [
      "ACCEPTED_CLOSING_SPEC_REQUIRED"
    ]
  },
  "v3": {
    "reasons": [
      "ACCEPTED_CLOSING_SPEC_REQUIRED"
    ],
    "independentlyAccepted": false
  }
};
