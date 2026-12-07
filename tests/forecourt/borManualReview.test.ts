import assert from 'node:assert/strict'
import test from 'node:test'
import { validateBorManualReview, selectManualBorDetails, resolveManualBorProcessingStatus, type BorManualReviewInput, type BorIndexedOutcome } from '../../src/modules/forecourt/domain/borRecoveryReview'

const inspect: BorManualReviewInput = {
  action:'inspect',borSeqNo:'60',sourceHash:'a'.repeat(64),confirmAction:'INSPECT_STORED_BOR',
  reviewReason:'Inspect original stored BOR',
}
const recover: BorManualReviewInput = {
  ...inspect,action:'recover',confirmAction:'RECOVER_BOR_ON_HOLD',entryNo:1,detailNo:2,
  financialEvidenceVerified:true,historicalMappingVerified:true,
}
const sales = [
  {entryNo:1,detailNo:1,errorText:'No error'},
  {entryNo:1,detailNo:2,errorText:'Fuelling data used error'},
  {entryNo:2,detailNo:1,errorText:'No error'},
]
const outcomes = (entries: Array<[string,BorIndexedOutcome]>) => new Map(entries)

test('inspection accepts only stored key and strips arbitrary sale or station overrides', () => {
  const validated = validateBorManualReview({...inspect,stationId:'other',amount:1,entryNo:99} as BorManualReviewInput)
  assert.deepEqual(validated,{action:'inspect',borSeqNo:'60',sourceHash:'a'.repeat(64),
    entryNo:null,detailNo:null,reviewReason:'Inspect original stored BOR',error27Corroborated:false})
})

test('manual reconstruction requires exact confirmation, valid detail and explicit evidence checks', () => {
  for (const change of [
    {action:['recover']}, {confirmAction:'RECOVER_ALL'}, {financialEvidenceVerified:false}, {historicalMappingVerified:false},
    {financialEvidenceVerified:'true'}, {entryNo:0}, {detailNo:101}, {detailNo:1.2},
    {entryNo:'1'}, {borSeqNo:'60;DROP'}, {sourceHash:'invalid'}, {reviewReason:' '},
    {reviewReason:'x'.repeat(1001)}, {reviewReason:{message:'not text'}},
  ]) assert.throws(()=>validateBorManualReview({...recover,...change} as BorManualReviewInput))
  assert.equal(validateBorManualReview(recover).detailNo,2)
})

test('inspection indexes missing details only and leaves previous decisions intact', () => {
  const existing=outcomes([['1:1','matched'],['1:2','conflict']])
  assert.deepEqual(selectManualBorDetails(sales,existing,validateBorManualReview(inspect)),[sales[2]])
})

test('manual reconstruction cannot target an unstaged sale or multiple details', () => {
  const valid=validateBorManualReview({...recover,error27Corroborated:true})
  assert.throws(()=>selectManualBorDetails(sales,outcomes([]),valid),/not staged/)
  const existing=outcomes([['1:2','review']])
  assert.deepEqual(selectManualBorDetails(sales,existing,valid),[sales[1]])
  assert.throws(()=>selectManualBorDetails([...sales,sales[1]],existing,valid),/not staged/)
})

test('error 27 requires explicit independent corroboration', () => {
  assert.throws(()=>selectManualBorDetails(sales,outcomes([['1:2','review']]),validateBorManualReview(recover)),/Error 27/)
  assert.equal(selectManualBorDetails(sales,outcomes([['1:2','conflict']]),
    validateBorManualReview({...recover,error27Corroborated:true})).length,1)
})

test('manual recovery preserves unresolved siblings and never marks partial inspection processed', () => {
  assert.equal(resolveManualBorProcessingStatus(sales,outcomes([['1:1','matched']])),'pending')
  assert.equal(resolveManualBorProcessingStatus(sales,outcomes([['1:1','matched'],['1:2','conflict'],['2:1','recovered']])),'failed')
  assert.equal(resolveManualBorProcessingStatus(sales,outcomes([['1:1','matched'],['1:2','review'],['2:1','recovered']])),'buffered')
  assert.equal(resolveManualBorProcessingStatus(sales,outcomes([['1:1','matched'],['1:2','recovered'],['2:1','matched']])),'processed')
})
