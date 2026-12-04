import test from 'node:test'
import assert from 'node:assert/strict'
import { validate, validateRequestBody } from '../utils/validation.js'

function runValidator(middleware, { value, source = 'body', role = 'employee' }) {
  const result = { status: 200, body: null, next: false }
  const req = { [source]: value, user: { role } }
  const res = {
    status(status) { result.status = status; return this },
    json(body) { result.body = body; return this },
  }
  middleware(req, res, () => { result.next = true })
  return result
}

test('declarative validation rejects unknown fields and accepts a declared body', () => {
  const middleware = validate({ name: { type: 'string', required: true } })
  assert.equal(runValidator(middleware, { value: { name: 'Ari', role: 'admin' } }).status, 400)
  assert.equal(runValidator(middleware, { value: { name: 'Ari' } }).next, true)
})

test('declarative validation rejects values with the wrong declared type', () => {
  const middleware = validate({ active: { type: 'boolean', required: true } })
  assert.equal(runValidator(middleware, { value: { active: 'true' } }).status, 400)
  assert.equal(runValidator(middleware, { value: { active: true } }).next, true)
})

test('declarative validation enforces required fields', () => {
  const middleware = validate({ recordId: { type: 'objectId', required: true } })
  assert.equal(runValidator(middleware, { value: {} }).status, 400)
  assert.equal(runValidator(middleware, { value: { recordId: '64b000000000000000000001' } }).next, true)
})

test('declarative validation rejects unknown query fields', () => {
  const middleware = validate({ page: 'integer' }, { source: 'query' })
  assert.equal(runValidator(middleware, { source: 'query', value: { page: '2', filter: 'all' } }).status, 400)
  assert.equal(runValidator(middleware, { source: 'query', value: { page: '2' } }).next, true)
})

test('immutable fields are rejected for non-admin users', () => {
  const middleware = validate({ role: { type: 'string', immutableForRoles: ['admin'] } })
  assert.equal(runValidator(middleware, { value: { role: 'manager' }, role: 'employee' }).status, 403)
})

test('immutable fields remain editable by explicitly permitted roles', () => {
  const middleware = validate({ role: { type: 'string', immutableForRoles: ['admin'] } })
  assert.equal(runValidator(middleware, { value: { role: 'manager' }, role: 'admin' }).next, true)
})

test('login validation accepts a valid email and password', () => {
  assert.deepEqual(validateRequestBody('login', { email: 'person@example.com', password: 'password' }), [])
})

test('signup validation rejects missing and malformed credentials', () => {
  const errors = validateRequestBody('signup', { name: 'A', phone: '123', email: 'bad-address', dateOfBirth: '2999-01-01', password: 'short' })
  assert.ok(errors.some((message) => message.includes('Name')))
  assert.ok(errors.some((message) => message.includes('Phone number')))
  assert.ok(errors.some((message) => message.includes('valid email')))
  assert.ok(errors.some((message) => message.includes('date of birth')))
  assert.ok(errors.some((message) => message.includes('8 characters')))
})

test('signup validation accepts all required personal details', () => {
  const errors = validateRequestBody('signup', { name: 'Jordan Lee', phone: '+15551234567', email: 'jordan@example.com', dateOfBirth: '1995-06-12', password: 'correct horse' })
  assert.deepEqual(errors, [])
})

test('validation rejects fields the endpoint does not accept', () => {
  const errors = validateRequestBody('profile', { name: 'Jordan Lee', email: 'jordan@example.com', role: 'admin' })
  assert.ok(errors.some((message) => message.includes('Unexpected field')))
})

test('chat requests validate messages and target identifiers', () => {
  assert.deepEqual(validateRequestBody('chatDirect', { userId: '64b000000000000000000001' }), [])
  assert.deepEqual(validateRequestBody('chatDepartment', { departmentId: '64b000000000000000000002' }), [])
  assert.deepEqual(validateRequestBody('chatMessage', { body: 'Hello team' }), [])
  assert.ok(validateRequestBody('chatDirect', { userId: 'bad-id' }).length)
  assert.ok(validateRequestBody('chatDepartment', { departmentId: 'bad-id' }).length)
  assert.ok(validateRequestBody('chatMessage', { body: '  ' }).length)
  assert.ok(validateRequestBody('chatMessage', { body: 'x'.repeat(4001) }).length)
})

test('inventory item and movement requests validate assignment, movement type, and purchase cost', () => {
  const validItem = { name: 'Printer paper', category: 'Stationery', sku: '', quantity: 0, openingUnitPrice: 0, reorderLevel: 5, unit: 'reams', location: '', supplier: '', description: '', purchaseDepartmentId: '64b000000000000000000001', salesDepartmentId: '64b000000000000000000002' }
  assert.deepEqual(validateRequestBody('inventoryItem', validItem), [])
  assert.ok(validateRequestBody('inventoryItem', { ...validItem, salesDepartmentId: 'bad-id' }).some((message) => /valid purchasing and sales departments/i.test(message)))
  assert.deepEqual(validateRequestBody('inventoryTransaction', { type: 'purchase', quantity: 4, unitPrice: 12.5, counterparty: 'Vendor', reference: '', notes: '' }), [])
  assert.deepEqual(validateRequestBody('inventoryTransaction', { type: 'sale', quantity: 2, unitPrice: 20, counterparty: 'Customer' }), [])
  assert.ok(validateRequestBody('inventoryTransaction', { type: 'purchase', quantity: 1, unitPrice: -1 }).some((message) => /valid unit price/i.test(message)))
})

test('task coverage requests require a valid employee, approved leave ID, and due date', () => {
  const validCoverageTask = {
    title: 'Prepare monthly payroll', assignedTo: '64b000000000000000000001', dueDate: '2026-11-10',
    coveringEmployeeId: '64b000000000000000000002', coverageLeaveId: '64b000000000000000000003',
  }
  assert.deepEqual(validateRequestBody('task', validCoverageTask), [])
  assert.ok(validateRequestBody('task', { ...validCoverageTask, coverageLeaveId: 'bad-id' }).some((message) => /approved leave request/i.test(message)))
  assert.ok(validateRequestBody('task', { ...validCoverageTask, dueDate: '' }).some((message) => /due date/i.test(message)))
  assert.ok(validateRequestBody('task', { ...validCoverageTask, coveringEmployeeId: undefined }).some((message) => /both the employee/i.test(message)))
})

test('profile validation accepts editable phone and birth date and rejects malformed values', () => {
  const validProfile = { name: 'Jordan Lee', email: 'jordan@example.com', phone: '+1 (555) 123-4567', dateOfBirth: '1995-06-12' }
  assert.deepEqual(validateRequestBody('profile', validProfile), [])
  assert.ok(validateRequestBody('profile', { ...validProfile, phone: '123' }).some((message) => /phone number/i.test(message)))
  assert.ok(validateRequestBody('profile', { ...validProfile, dateOfBirth: '2999-01-01' }).some((message) => message.includes('date of birth')))
})

test('invoice validation accepts a valid draft without a customer email', () => {
  const errors = validateRequestBody('invoice', {
    customerName: 'Orbit Customer', customerEmail: '', dueDate: '2026-11-01', notes: '', status: 'draft',
    items: [{ description: 'Consulting', quantity: 2, unitPrice: 50 }],
  })
  assert.deepEqual(errors, [])
})

test('bulk import validation enforces its row cap and object shape', () => {
  assert.ok(validateRequestBody('userImport', { users: Array.from({ length: 101 }, () => ({})) }).length)
  assert.ok(validateRequestBody('userImport', { users: ['not a row'] }).length)
})

test('attendance GPS validation bounds coordinates and records a separate device timestamp', () => {
  const location = { latitude: 51.5, longitude: -0.12, accuracyMeters: 24, clientReportedAt: '2026-10-24T10:00:00.000Z' }
  assert.deepEqual(validateRequestBody('location', { location }), [])
  assert.ok(validateRequestBody('location', { location: { ...location, accuracyMeters: 50_001 } }).length)
  assert.ok(validateRequestBody('location', { location: { ...location, latitude: 91 } }).length)
})

test('attendance correction and manager review require a reason and review note', () => {
  const location = { latitude: 51.5, longitude: -0.12, accuracyMeters: 24 }
  assert.deepEqual(validateRequestBody('locationCorrection', { location, reason: 'Device reported the wrong location.' }), [])
  assert.ok(validateRequestBody('locationCorrection', { location, reason: 'x' }).length)
  assert.deepEqual(validateRequestBody('locationReview', { decision: 'approve-correction', message: 'Verified with the employee.' }), [])
  assert.ok(validateRequestBody('locationReview', { decision: 'delete-record', message: 'Reviewed.' }).length)
})

test('GPS failure can be recorded with an explanation and a pending human review', () => {
  assert.deepEqual(validateRequestBody('checkIn', { exceptionReason: 'Location permission is unavailable on my device.' }), [])
  assert.ok(validateRequestBody('checkIn', { exceptionReason: 'x' }).length)
  assert.deepEqual(validateRequestBody('checkIn', { location: { latitude: 10, longitude: 20, accuracyMeters: 25 } }), [])
})
